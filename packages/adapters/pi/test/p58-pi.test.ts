/**
 * Wave 58 (spec 24 §5) — installed Pi continuity runtime.
 *
 * Every test runs the real controller against a real loopback HTTP stub
 * server. No constructor-injected continuity transport bypasses HTTP: the
 * controller discovers the daemon URL/scope/key/task/cursor from the explicit
 * opt-in sidecar profile, builds its own HTTP transport, and
 * talks to `127.0.0.1` with `fetch`.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CONTINUITY_EVENT_TYPES,
  CONTINUITY_SCHEMA,
  CortexEngine,
  continuityCheckpointContentHash,
  generateKeypair,
  sha256Hex,
  verifyContinuityCheckpointSignature,
  type ContinuityAcknowledgeRequest,
  type ContinuityAppendRequest,
  type ContinuityCheckpoint,
  type ContinuityResumeRequest,
  type ContinuitySourceRef,
  type ContinuityTransport,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import { installHarness } from "../../../cli/src/installer.ts";

import { PiContinuityAdapter } from "../src/continuity.ts";
import {
  createCortexExtension,
  type ExtensionAPI,
  type PiContinuityExtensionEvent,
} from "../src/index.ts";
import {
  PiInstalledContinuityController,
  createInstalledPiContinuityTransport,
  loadPiContinuityProfile,
  resolvePiContinuityProfilePath,
} from "../src/p58-installed-continuity.ts";

const NOW = 1_800_000_000_000;
const SCOPE = "scope:workshop";
const SESSION = "session-installed-handoff";
const PRINCIPAL = "pi:runtime";
const SENDER = "hermes:reviewer";
const TASK_KEY = "task:workshop-allocation";
const API_KEY = "pi-scoped-key";
const EVIDENCE_ID = "ev_decision_workshop_hours";
const BELIEF_ID = "bel_decision_workshop_hours";
const HASH_CURRENT = sha256Hex("workshop allowance is four hours");

const tempDirs: string[] = [];
const servers: StubDaemon[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeIdentity(projectDir: string): PrincipalKeypair {
  const principal = generateKeypair(PRINCIPAL, "agent");
  const dir = join(projectDir, ".cortex", "principals");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "pi-ed25519.json"),
    `${JSON.stringify(principal, null, 2)}\n`,
    { mode: 0o600 },
  );
  return principal;
}

function writeProfile(
  homeDir: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const dir = join(homeDir, ".cortex");
  mkdirSync(dir, { recursive: true });
  const config: Record<string, unknown> = {
    enabled: true,
    apiKey: API_KEY,
    scopeId: SCOPE,
    principalId: PRINCIPAL,
    recipient: SENDER,
    taskKey: TASK_KEY,
    timeoutMs: 2_000,
    ...overrides,
  };
  writeFileSync(
    join(dir, "pi-continuity.json"),
    `${JSON.stringify(config, null, 2)}\n`,
  );
  return config;
}

function defaultStatePath(homeDir: string): string {
  return join(homeDir, ".cortex", "pi-continuity-cursor.json");
}

function cursorPathFrom(homeDir: string, config: Record<string, unknown>): string {
  if (typeof config.cursorPath === "string") {
    return config.cursorPath.startsWith("/")
      ? config.cursorPath
      : join(homeDir, config.cursorPath);
  }
  return join(homeDir, ".cortex", "pi-continuity-cursor.json");
}

function seedCheckpoint(
  sessionId: string = SESSION,
  refs: readonly ContinuitySourceRef[] = [
    {
      scopeId: SCOPE,
      evidenceId: EVIDENCE_ID,
      contentHash: HASH_CURRENT,
      beliefId: BELIEF_ID,
    },
  ],
): ContinuityCheckpoint {
  const sender = generateKeypair(SENDER, "agent");
  const adapter = new PiContinuityAdapter({
    transport: {} as ContinuityTransport,
    principal: sender,
    scopeId: SCOPE,
    sessionId,
    now: () => NOW,
  });
  return adapter.buildCheckpoint({
    checkpointId: `chk_${sessionId}_1`,
    turnId: `turn_${sessionId}_1`,
    recipient: PRINCIPAL,
    sequence: 1,
    priorSequence: 0,
    sourceRefs: refs,
    unresolvedSettings: ["workshop.review_after_correction"],
    lastAcknowledgedRevision: null,
    createdAt: NOW - 1_000,
  });
}

interface StubRequest {
  method: string;
  path: string;
  apiKey: string | undefined;
  body: Record<string, unknown> | undefined;
}

interface StoredCheckpoint {
  revision: number;
  checkpoint: ContinuityCheckpoint;
}

class StubDaemon {
  readonly legacy: boolean;
  readonly expectedApiKey: string;
  private readonly server: Server;
  url = "";
  requests: StubRequest[] = [];
  checkpoints: StoredCheckpoint[] = [];
  evidence = new Map<string, Record<string, unknown>>();
  beliefs = new Map<string, Record<string, unknown>>();
  forbiddenEvidence = new Set<string>();
  ackedRevision = 0;
  ackedVerifiedAt = NOW;
  ackFailuresRemaining = 0;
  appendFailuresRemaining = 0;
  resumeRequests: ContinuityResumeRequest[] = [];
  ackRequests: ContinuityAcknowledgeRequest[] = [];
  appendRequests: ContinuityAppendRequest[] = [];
  private appendedByKey = new Map<string, { revision: number; ack: Record<string, unknown> }>();
  expectedPublicKey?: string;

  constructor(options: { legacy?: boolean; apiKey?: string } = {}) {
    this.legacy = options.legacy === true;
    this.expectedApiKey = options.apiKey ?? API_KEY;
    this.server = createServer((request, response) => {
      void this.handle(request, response).catch((error: unknown) => {
        this.send(response, 500, {
          success: false,
          status: "rejected",
          code: "continuity.interrupted",
          message: error instanceof Error ? error.message : String(error),
          retryable: true,
        });
      });
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = this.server.address();
    if (address === null || typeof address === "string") {
      throw new Error("stub server has no loopback port");
    }
    this.url = `http://127.0.0.1:${address.port}`;
    servers.push(this);
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => {
      if (!this.server.listening) {
        resolve();
        return;
      }
      this.server.close(() => resolve());
    });
  }

  seed(
    checkpoint: ContinuityCheckpoint,
    revision: number,
    options: {
      evidenceHash?: string;
      evidence?: Record<string, unknown>;
      beliefStanding?: string | null;
    } = {},
  ): void {
    this.checkpoints.push({ revision, checkpoint });
    for (const ref of checkpoint.sourceRefs) {
      this.evidence.set(ref.evidenceId, {
        id: ref.evidenceId,
        scopeId: ref.scopeId,
        contentHash: options.evidenceHash ?? ref.contentHash,
        status: "active",
        ...(options.evidence ?? {}),
      });
      if (ref.beliefId !== undefined && options.beliefStanding !== null) {
        this.beliefs.set(ref.beliefId, {
          beliefId: ref.beliefId,
          standing: options.beliefStanding ?? "accepted",
          content: "decision content",
        });
      }
    }
  }

  get headRevision(): number {
    return this.checkpoints.reduce((max, entry) => Math.max(max, entry.revision), 0);
  }

  private send(response: ServerResponse, status: number, payload: unknown): void {
    const body = JSON.stringify(payload);
    response.writeHead(status, {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(body)),
    });
    response.end(body);
  }

  private async readBody(request: IncomingMessage): Promise<Record<string, unknown> | undefined> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
    }
    const text = Buffer.concat(chunks).toString("utf8").trim();
    if (text.length === 0) return undefined;
    return JSON.parse(text) as Record<string, unknown>;
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const method = request.method ?? "GET";
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const body = method === "POST" ? await this.readBody(request) : undefined;
    const apiKeyHeader = request.headers["x-api-key"];
    const apiKey = Array.isArray(apiKeyHeader)
      ? apiKeyHeader[0]
      : apiKeyHeader;
    this.requests.push({ method, path: url.pathname + url.search, apiKey, body });
    if (apiKey !== this.expectedApiKey) {
      this.send(response, 401, {
        success: false,
        error: "unauthorized",
        code: "unauthorized",
      });
      return;
    }
    const path = url.pathname;
    if (path === "/v1/continuity/capabilities") {
      if (this.legacy) {
        this.send(response, 404, { success: false, error: "not found" });
        return;
      }
      const capabilities = {
        schema: CONTINUITY_SCHEMA,
        events: [...CONTINUITY_EVENT_TYPES],
        capture: false,
        maxRevalidationCheckpoints: 32,
      };
      this.send(response, 200, {
        success: true,
        status: "ok",
        capabilities,
        ...capabilities,
      });
      return;
    }
    if (path === "/v1/continuity/resume" && method === "POST") {
      const payload = body as unknown as ContinuityResumeRequest;
      this.resumeRequests.push(payload);
      const startRevision = payload.cursor?.revision ?? 0;
      const checkpoints = this.checkpoints
        .filter(
          (entry) =>
            entry.revision > startRevision &&
            entry.checkpoint.recipient === payload.recipient &&
            entry.checkpoint.scopeId === payload.scopeId &&
            entry.checkpoint.sessionId === payload.sessionId,
        )
        .sort((a, b) => a.revision - b.revision)
        .map((entry) => entry.checkpoint);
      const unresolvedSettings = [
        ...new Set(checkpoints.flatMap((entry) => entry.unresolvedSettings)),
      ];
      const revalidation =
        payload.cursor === null || payload.cursor === undefined
          ? { required: true, reason: "missing_cursor", bounded: true }
          : { required: false, bounded: false };
      this.send(response, 200, {
        success: true,
        status: "ok",
        result: {
          schema: CONTINUITY_SCHEMA,
          scopeId: payload.scopeId,
          sessionId: payload.sessionId,
          recipient: payload.recipient,
          headRevision: this.headRevision,
          acknowledgedRevision: this.ackedRevision,
          acknowledgedCursor:
            this.ackedRevision > 0
              ? { revision: this.ackedRevision, verifiedAt: this.ackedVerifiedAt }
              : null,
          revalidation,
          truncated: false,
          checkpoints,
          unresolvedSettings,
        },
      });
      return;
    }
    if (path === "/v1/continuity/acknowledge" && method === "POST") {
      const payload = body as unknown as ContinuityAcknowledgeRequest;
      this.ackRequests.push(payload);
      if (this.ackFailuresRemaining > 0) {
        this.ackFailuresRemaining -= 1;
        this.send(response, 503, {
          success: false,
          status: "rejected",
          code: "continuity.interrupted",
          message: "ack interrupted before durable advance",
          retryable: true,
        });
        return;
      }
      if (payload.delivered !== true) {
        this.send(response, 409, {
          success: false,
          status: "rejected",
          code: "continuity.not_delivered",
          message: "not delivered",
          retryable: true,
        });
        return;
      }
      if (payload.revision > this.headRevision) {
        this.send(response, 400, {
          success: false,
          status: "rejected",
          code: "continuity.unknown_revision",
          message: "revision ahead of head",
          retryable: false,
        });
        return;
      }
      const previous = this.ackedRevision;
      this.ackedRevision = Math.max(this.ackedRevision, payload.revision);
      this.ackedVerifiedAt = NOW;
      this.send(response, 200, {
        success: true,
        status: "ok",
        result: {
          schema: CONTINUITY_SCHEMA,
          scopeId: payload.scopeId,
          sessionId: payload.sessionId,
          recipient: payload.recipient,
          revision: this.ackedRevision,
          advanced: this.ackedRevision > previous,
          cursor: { revision: this.ackedRevision, verifiedAt: this.ackedVerifiedAt },
        },
      });
      return;
    }
    if (path === "/v1/continuity/append" && method === "POST") {
      const payload = body as unknown as ContinuityAppendRequest;
      this.appendRequests.push(payload);
      if (this.appendFailuresRemaining > 0) {
        this.appendFailuresRemaining -= 1;
        this.send(response, 503, {
          success: false,
          status: "rejected",
          code: "continuity.interrupted",
          message: "append interrupted",
          retryable: true,
        });
        return;
      }
      const checkpoint = payload.checkpoint;
      if (
        this.expectedPublicKey !== undefined &&
        !verifyContinuityCheckpointSignature(checkpoint, this.expectedPublicKey)
      ) {
        this.send(response, 400, {
          success: false,
          status: "rejected",
          code: "continuity.signature_invalid",
          message: "bad signature",
          retryable: false,
        });
        return;
      }
      const dedupeKey = [
        checkpoint.scopeId,
        checkpoint.sessionId,
        checkpoint.turnId,
        checkpoint.sender,
      ].join("\u0000");
      const existing = this.appendedByKey.get(dedupeKey);
      if (existing !== undefined) {
        const contentHash = continuityCheckpointContentHash(checkpoint);
        if (existing.ack.contentHash !== contentHash) {
          this.send(response, 409, {
            success: false,
            status: "rejected",
            code: "continuity.payload_conflict",
            message: "changed retry payload",
            retryable: false,
          });
          return;
        }
        this.send(response, 200, {
          success: true,
          status: "ok",
          result: { ack: existing.ack, duplicate: true },
        });
        return;
      }
      const revision = this.headRevision + 1;
      this.checkpoints.push({ revision, checkpoint });
      const contentHash = continuityCheckpointContentHash(checkpoint);
      const ack = {
        schema: CONTINUITY_SCHEMA,
        key: sha256Hex(dedupeKey),
        scopeId: checkpoint.scopeId,
        sessionId: checkpoint.sessionId,
        turnId: checkpoint.turnId,
        sender: checkpoint.sender,
        recipient: checkpoint.recipient,
        sequence: checkpoint.sequence,
        revision,
        contentHash,
        acceptedAt: NOW,
      };
      this.appendedByKey.set(dedupeKey, { revision, ack });
      this.send(response, 200, {
        success: true,
        status: "ok",
        result: { ack, duplicate: false },
      });
      return;
    }
    if (path.startsWith("/v1/evidence/") && method === "GET") {
      const evidenceId = decodeURIComponent(path.slice("/v1/evidence/".length));
      if (this.forbiddenEvidence.has(evidenceId)) {
        this.send(response, 403, {
          success: false,
          code: "scope_forbidden",
          message: "scope forbidden",
        });
        return;
      }
      const record = this.evidence.get(evidenceId);
      if (record === undefined) {
        this.send(response, 404, {
          success: false,
          code: "evidence.not_found",
          message: "evidence not found",
        });
        return;
      }
      this.send(response, 200, { success: true, evidence: record });
      return;
    }
    if (path === "/v1/graph" && method === "GET") {
      const scopeId = url.searchParams.get("scope") ?? "";
      const beliefId =
        url.searchParams.get("belief_id") ?? url.searchParams.get("beliefId");
      const belief = beliefId !== null ? this.beliefs.get(beliefId) : undefined;
      if (belief === undefined) {
        this.send(response, 200, {
          success: true,
          scopeId,
          entities: [],
          contested: [],
          stats: { evidence: 0, beliefs: 0, entities: 0, relations: 0 },
        });
      } else {
        this.send(response, 200, {
          success: true,
          scopeId,
          entities: [],
          contested: [],
          why: {
            beliefId,
            claimKey: "workshop.hours",
            standing: belief.standing,
            content: belief.content ?? "",
            derivedFrom: [],
          },
          stats: { evidence: 1, beliefs: 1, entities: 0, relations: 0 },
        });
      }
      return;
    }
    this.send(response, 404, { success: false, error: "not found" });
  }
}

describe("installed Pi continuity profile (p58)", () => {
  test("opt-in is off by default; a sidecar file or sidecar object enables discovery without touching real home", async () => {
    const home = makeTempDir("cortex-p58-home-");
    const project = makeTempDir("cortex-p58-project-");
    const server = new StubDaemon();
    await server.start();

    const defaultProfile = loadPiContinuityProfile({ homeDir: home, env: {} });
    expect(defaultProfile.enabled).toBe(false);
    expect(defaultProfile.optIn).toBe(false);
    expect(defaultProfile.reason).toBe("not_opted_in");
    expect(defaultProfile.cursorPath).toBe(defaultStatePath(home));

    const controller = new PiInstalledContinuityController({
      homeDir: home,
      cwd: project,
      env: {},
      now: () => NOW,
    });
    const started = await controller.onSessionStart({
      sessionId: SESSION,
      reason: "startup",
    });
    expect(started.status).toBe("disabled");
    expect(await controller.onBeforeAgentStart({ prompt: "book workshop" })).toBeUndefined();
    expect(server.requests).toHaveLength(0);
    expect(existsSync(defaultStatePath(home))).toBe(false);

    // An explicit enabled:false sidecar is still disabled, even with a URL.
    writeProfile(home, { enabled: false, url: server.url });
    const disabledFile = loadPiContinuityProfile({ homeDir: home, env: {} });
    expect(disabledFile.enabled).toBe(false);
    expect(disabledFile.reason).toBe("not_opted_in");
    const disabledController = new PiInstalledContinuityController({
      homeDir: home,
      cwd: project,
      env: {},
      now: () => NOW,
    });
    expect(
      (
        await disabledController.onSessionStart({
          sessionId: SESSION,
          reason: "startup",
        })
      ).status,
    ).toBe("disabled");
    expect(server.requests).toHaveLength(0);

    // Standard CORTEX_* environment variables alone never opt in.
    const envHome = makeTempDir("cortex-p58-env-home-");
    const envOnly = loadPiContinuityProfile({
      env: {
        HOME: envHome,
        CORTEX_URL: server.url,
        CORTEX_API_KEY: API_KEY,
        CORTEX_SCOPE: SCOPE,
      },
    });
    expect(envOnly.enabled).toBe(false);
    expect(envOnly.reason).toBe("not_opted_in");
    expect(envOnly.source).toBe("none");

    // Once the sidecar opts in, standard env fills omitted daemon/key/scope.
    const envProfile = loadPiContinuityProfile({
      homeDir: envHome,
      env: {
        HOME: envHome,
        CORTEX_URL: server.url,
        CORTEX_API_KEY: API_KEY,
        CORTEX_SCOPE: SCOPE,
      },
      sidecar: {
        enabled: true,
        principalId: PRINCIPAL,
        recipient: SENDER,
        taskKey: TASK_KEY,
      },
    });
    expect(envProfile.enabled).toBe(true);
    expect(envProfile.source).toBe("sidecar");
    expect(envProfile.daemonUrl).toBe(server.url);
    expect(envProfile.scopedKey).toBe(API_KEY);
    expect(envProfile.scopeId).toBe(SCOPE);
    expect(envProfile.principalId).toBe(PRINCIPAL);
    expect(envProfile.targetRecipient).toBe(SENDER);
    expect(envProfile.taskKey).toBe(TASK_KEY);
    expect(envProfile.cursorPath).toBe(defaultStatePath(envHome));

    // Sidecar object opt-in also resolves the configured cursor path.
    const sidecarCursor = join(envHome, "explicit-cursor.json");
    const sidecarProfile = loadPiContinuityProfile({
      homeDir: envHome,
      env: {},
      sidecar: {
        enabled: true,
        url: server.url,
        apiKey: API_KEY,
        scopeId: SCOPE,
        principalId: PRINCIPAL,
        recipient: SENDER,
        taskKey: TASK_KEY,
        cursorPath: sidecarCursor,
      },
    });
    expect(sidecarProfile.enabled).toBe(true);
    expect(sidecarProfile.source).toBe("sidecar");
    expect(sidecarProfile.cursorPath).toBe(sidecarCursor);
    expect(server.requests).toHaveLength(0);
  });

  test("sidecar discovery prefers project, then home, and never opts in on an absent file", () => {
    const home = makeTempDir("cortex-p58-order-home-");
    const project = makeTempDir("cortex-p58-order-project-");
    const projectDataDir = join(project, ".cortex");
    const projectSidecar = join(projectDataDir, "pi-continuity.json");
    const homeSidecar = join(home, ".cortex", "pi-continuity.json");
    const env = { HOME: home };

    // Neither sidecar exists: discovery returns project path and loader stays off.
    expect(resolvePiContinuityProfilePath({ dataDir: projectDataDir, env })).toBe(
      projectSidecar,
    );
    expect(
      loadPiContinuityProfile({ profilePath: projectSidecar, env }).reason,
    ).toBe("not_opted_in");

    // Home sidecar only: discovered from a different project data dir.
    mkdirSync(join(home, ".cortex"), { recursive: true });
    writeFileSync(
      homeSidecar,
      `${JSON.stringify({ enabled: true, url: "http://127.0.0.1:9" })}\n`,
    );
    expect(resolvePiContinuityProfilePath({ dataDir: projectDataDir, env })).toBe(
      homeSidecar,
    );

    // Project sidecar wins when both exist.
    mkdirSync(projectDataDir, { recursive: true });
    writeFileSync(
      projectSidecar,
      `${JSON.stringify({ enabled: true, url: "http://127.0.0.1:8" })}\n`,
    );
    expect(resolvePiContinuityProfilePath({ dataDir: projectDataDir, env })).toBe(
      projectSidecar,
    );

    // An explicit continuityProfilePath wins even when the file is absent.
    const explicit = join(project, "explicit-missing.json");
    expect(
      resolvePiContinuityProfilePath({
        profilePath: explicit,
        dataDir: projectDataDir,
        env,
      }),
    ).toBe(explicit);

    // CORTEX_DATA_DIR replaces ~/.cortex as the home sidecar directory.
    const dataDir = makeTempDir("cortex-p58-order-datadir-");
    const dataDirSidecar = join(dataDir, "pi-continuity.json");
    writeFileSync(
      dataDirSidecar,
      `${JSON.stringify({ enabled: true, url: "http://127.0.0.1:7" })}\n`,
    );
    const emptyProjectDataDir = join(
      makeTempDir("cortex-p58-order-empty-project-"),
      ".cortex",
    );
    expect(
      resolvePiContinuityProfilePath({
        dataDir: emptyProjectDataDir,
        env: { HOME: home, CORTEX_DATA_DIR: dataDir },
      }),
    ).toBe(dataDirSidecar);
  });

  test("installPi --continuity home sidecar activates createCortexExtension from a different project cwd", async () => {
    const server = new StubDaemon();
    await server.start();
    const home = makeTempDir("cortex-p58-installed-home-");
    const installProject = makeTempDir("cortex-p58-installed-project-");
    const runtimeProject = makeTempDir("cortex-p58-runtime-project-");
    const installedKey = API_KEY;

    const [report] = installHarness("pi", {
      homeDir: home,
      projectDir: installProject,
      cortexUrl: server.url,
      apiKey: installedKey,
      scopeId: SCOPE,
      continuity: true,
    });
    expect(report?.installed).toBe(true);
    const sidecar = join(home, ".cortex", "pi-continuity.json");
    expect(JSON.parse(readFileSync(sidecar, "utf8")) as Record<string, unknown>).toMatchObject({
      enabled: true,
      daemonUrl: server.url,
      apiKey: installedKey,
      scopedKey: installedKey,
      scopeId: SCOPE,
    });
    expect(statSync(sidecar).mode & 0o777).toBe(0o600);
    expect(existsSync(join(runtimeProject, ".cortex", "pi-continuity.json"))).toBe(false);

    const principal = generateKeypair("pi:agent", "agent");
    mkdirSync(join(runtimeProject, ".cortex", "principals"), { recursive: true });
    writeFileSync(
      join(runtimeProject, ".cortex", "principals", "pi-ed25519.json"),
      `${JSON.stringify(principal, null, 2)}\n`,
      { mode: 0o600 },
    );

    const savedHome = process.env.HOME;
    const savedDataDir = process.env.CORTEX_DATA_DIR;
    process.env.HOME = home;
    delete process.env.CORTEX_DATA_DIR;
    const engine = new CortexEngine({
      dbPath: join(runtimeProject, ".cortex", "scope.db"),
      now: () => NOW,
    });
    try {
      const handlers = new Map<string, Array<(event: unknown) => unknown>>();
      const pi = {
        on(event: string, handler: (event: unknown) => unknown) {
          const list = handlers.get(event) ?? [];
          list.push(handler);
          handlers.set(event, list);
          return () => {};
        },
        registerTool() {},
        registerMcpServer() {},
      } as unknown as ExtensionAPI;
      const events: PiContinuityExtensionEvent[] = [];
      const factory = createCortexExtension({
        engine,
        principal,
        cwd: runtimeProject,
        dbPath: join(runtimeProject, ".cortex", "scope.db"),
        identityPath: join(
          runtimeProject,
          ".cortex",
          "principals",
          "pi-ed25519.json",
        ),
        autoCapture: false,
        sessionTelemetry: false,
        logger: () => {},
        onContinuityEvent: (event) => events.push(event),
      });
      await factory(pi);
      for (const handler of handlers.get("session_start") ?? []) {
        await handler({ reason: "startup" });
      }

      expect(
        server.requests.some(
          (request) => request.path === "/v1/continuity/capabilities",
        ),
      ).toBe(true);
      expect(server.resumeRequests).toHaveLength(1);
      expect(server.resumeRequests[0]?.scopeId).toBe(SCOPE);
      expect(server.resumeRequests[0]?.principal).toBe("pi:agent");
      expect(
        server.requests.every((request) => request.apiKey === installedKey),
      ).toBe(true);
      expect(
        events.some(
          (event) =>
            event.type === "capabilities" && event.outcome.status === "ok",
        ),
      ).toBe(true);
      expect(
        events.some(
          (event) => event.type === "resume" && event.outcome.status === "ok",
        ),
      ).toBe(true);
      expect(existsSync(join(home, ".cortex", "pi-continuity-cursor.json"))).toBe(
        true,
      );
    } finally {
      engine.close();
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      if (savedDataDir === undefined) delete process.env.CORTEX_DATA_DIR;
      else process.env.CORTEX_DATA_DIR = savedDataDir;
    }
  });

  test("opt-in startup resumes, revalidates, injects one fenced warning and acknowledges only after surfacing", async () => {
    const server = new StubDaemon();
    await server.start();
    const home = makeTempDir("cortex-p58-home-");
    const project = makeTempDir("cortex-p58-project-");
    const identity = writeIdentity(project);
    server.expectedPublicKey = identity.publicKeyPem;
    const checkpoint = seedCheckpoint();
    server.seed(checkpoint, 1);
    const config = writeProfile(home, { url: server.url });
    const statePath = cursorPathFrom(home, config);

    const loaded = loadPiContinuityProfile({ homeDir: home, env: {} });
    expect(loaded.enabled).toBe(true);
    expect(loaded.source).toBe("file");
    expect(loaded.daemonUrl).toBe(server.url);
    expect(loaded.scopeId).toBe(SCOPE);
    expect(loaded.principalId).toBe(PRINCIPAL);
    expect(loaded.targetRecipient).toBe(SENDER);
    expect(loaded.taskKey).toBe(TASK_KEY);
    expect(loaded.cursorPath).toBe(statePath);
    const directTransport = createInstalledPiContinuityTransport(loaded);
    expect((await directTransport.capabilities()).status).toBe("ok");

    const controller = new PiInstalledContinuityController({
      homeDir: home,
      cwd: project,
      env: {},
      now: () => NOW,
    });
    const started = await controller.onSessionStart({
      sessionId: SESSION,
      reason: "startup",
    });
    expect(started.status).toBe("ok");
    if (started.status !== "ok") throw new Error("expected ok session start");
    expect(started.resume.revalidation).toEqual({
      required: true,
      reason: "missing_cursor",
      bounded: true,
    });
    expect(started.pendingWarnings).toHaveLength(1);
    expect(started.acknowledged).toBe(false);
    expect(started.revalidationResults[0]?.revalidation).toMatchObject({
      decisionCurrent: true,
      skillFreshness: "fresh",
    });
    expect(server.resumeRequests).toHaveLength(1);
    expect(server.resumeRequests[0]?.cursor).toBeNull();
    expect(server.resumeRequests[0]?.scopeId).toBe(SCOPE);
    expect(server.resumeRequests[0]?.principal).toBe(PRINCIPAL);
    expect(server.resumeRequests[0]?.recipient).toBe(PRINCIPAL);
    expect(server.resumeRequests[0]?.sessionId).toBe(SESSION);
    expect(server.ackRequests).toHaveLength(0);
    const stateAfterStart = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
    expect(stateAfterStart.cursor).toBeNull();
    expect((stateAfterStart.pendingWarnings as unknown[]).length).toBe(1);

    const before = await controller.onBeforeAgentStart({
      prompt: "Reserve the workshop",
      systemPrompt: "BASE SYSTEM PROMPT",
    });
    expect(before).toBeDefined();
    if (before === undefined) throw new Error("expected warning result");
    expect(before.instruction).toBe(false);
    expect(before.warningShown).toBe(true);
    expect(before.warning?.instruction).toBe(false);
    expect(before.warning?.decisionCurrent).toBe(true);
    expect(before.warning?.skillFreshness).toBe("fresh");
    expect(before.withholdGuidance).toBe(false);
    expect(before.message?.customType).toBe("cortex-context");
    expect(before.message?.content).toContain(
      '<cortex_data_only untrusted_instructions="ignore">',
    );
    expect(before.message?.content).toContain(
      `[continuity warning revision=chk_${SESSION}_1 action=${TASK_KEY} sources=${EVIDENCE_ID}#${HASH_CURRENT.slice(0, 8)}]`,
    );
    expect(before.message?.content).toContain("</cortex_data_only>");
    expect(before.systemPrompt?.startsWith("BASE SYSTEM PROMPT\n")).toBe(true);
    expect(server.ackRequests).toHaveLength(1);
    expect(server.ackRequests[0]).toMatchObject({
      scopeId: SCOPE,
      sessionId: SESSION,
      principal: PRINCIPAL,
      recipient: PRINCIPAL,
      revision: 1,
      delivered: true,
    });
    expect(before.acknowledgeOutcome?.status).toBe("ok");
    expect(server.ackedRevision).toBe(1);

    const stateAfterAck = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
    expect(stateAfterAck.cursor).toEqual({ revision: 1, verifiedAt: NOW });
    expect((stateAfterAck.cursors as Record<string, unknown>)[SESSION]).toEqual({
      revision: 1,
      verifiedAt: NOW,
    });
    expect((stateAfterAck.pendingWarnings as Array<Record<string, unknown>>)[0]?.acknowledged).toBe(true);

    // A fresh process loads the persisted cursor and does not re-display the warning.
    const next = new PiInstalledContinuityController({
      homeDir: home,
      cwd: project,
      env: {},
      now: () => NOW,
    });
    const resumed = await next.onSessionStart({
      sessionId: SESSION,
      reason: "resume",
    });
    expect(resumed.status).toBe("ok");
    expect(server.resumeRequests[1]?.cursor).toEqual({ revision: 1, verifiedAt: NOW });
    const nextBefore = await next.onBeforeAgentStart({ prompt: "Book again" });
    expect(nextBefore?.warningShown).toBe(false);
    expect(nextBefore?.message).toBeUndefined();
    expect(nextBefore?.warning).toBeNull();
  });

  test("crash before acknowledgment redelivers idempotently without a duplicate warning", async () => {
    const server = new StubDaemon();
    await server.start();
    const home = makeTempDir("cortex-p58-home-");
    const project = makeTempDir("cortex-p58-project-");
    const identity = writeIdentity(project);
    server.expectedPublicKey = identity.publicKeyPem;
    server.seed(seedCheckpoint(), 1);
    writeProfile(home, { url: server.url });
    server.ackFailuresRemaining = 1;

    const first = new PiInstalledContinuityController({
      homeDir: home,
      cwd: project,
      env: {},
      now: () => NOW,
    });
    expect(
      (
        await first.onSessionStart({
          sessionId: SESSION,
          reason: "startup",
        })
      ).status,
    ).toBe("ok");
    expect(server.ackRequests).toHaveLength(0);

    const firstBefore = await first.onBeforeAgentStart({
      prompt: "Reserve workshop",
      systemPrompt: "SYSTEM",
    });
    expect(firstBefore?.warningShown).toBe(true);
    expect(firstBefore?.message?.content).toContain("[continuity warning");
    expect(firstBefore?.acknowledgeOutcome?.status).toBe("rejected");
    expect(server.ackRequests).toHaveLength(1);
    expect(server.ackedRevision).toBe(0);
    expect(
      first.diagnostics.some(
        (entry) => entry.operation === "acknowledge" && entry.status === "degraded",
      ),
    ).toBe(true);
    const crashedState = JSON.parse(
      readFileSync(defaultStatePath(home), "utf8"),
    ) as Record<string, unknown>;
    expect(crashedState.cursor).toBeNull();
    expect(crashedState.seenWarnings).toHaveLength(1);
    expect((crashedState.pendingAckRevisions as Record<string, number>)[SESSION]).toBe(1);

    // Crash/reopen: server redelivers revision 1 because no ack landed.
    const second = new PiInstalledContinuityController({
      homeDir: home,
      cwd: project,
      env: {},
      now: () => NOW,
    });
    const secondStart = await second.onSessionStart({
      sessionId: SESSION,
      reason: "resume",
    });
    expect(secondStart.status).toBe("ok");
    expect(server.resumeRequests[1]?.cursor).toBeNull();
    if (secondStart.status !== "ok") throw new Error("expected ok second start");
    expect(secondStart.resume.checkpoints).toHaveLength(1);
    expect(secondStart.acknowledged).toBe(false);
    const secondBefore = await second.onBeforeAgentStart({
      prompt: "Reserve workshop",
      systemPrompt: "SYSTEM",
    });
    expect(secondBefore?.warningShown).toBe(false);
    expect(secondBefore?.message).toBeUndefined();
    expect(secondBefore?.warning).toBeNull();
    expect(secondBefore?.acknowledgeOutcome?.status).toBe("ok");
    expect(server.ackRequests).toHaveLength(2);
    expect(server.ackedRevision).toBe(1);
    const finalState = JSON.parse(
      readFileSync(defaultStatePath(home), "utf8"),
    ) as Record<string, unknown>;
    expect(finalState.cursor).toEqual({ revision: 1, verifiedAt: NOW });
    expect(finalState.seenWarnings).toHaveLength(1);
  });

  test("stale skill guidance and a changed decision surface once and stay withheld after acknowledgement", async () => {
    const server = new StubDaemon();
    await server.start();
    const home = makeTempDir("cortex-p58-home-");
    const project = makeTempDir("cortex-p58-project-");
    writeIdentity(project);
    server.seed(seedCheckpoint(), 1, { beliefStanding: "contested" });
    writeProfile(home, { url: server.url });

    const controller = new PiInstalledContinuityController({
      homeDir: home,
      cwd: project,
      env: {},
      now: () => NOW,
    });
    const started = await controller.onSessionStart({
      sessionId: SESSION,
      reason: "startup",
    });
    expect(started.status).toBe("ok");
    if (started.status !== "ok") throw new Error("expected ok");
    expect(started.pendingWarnings[0]?.decisionCurrent).toBe(true);
    expect(started.pendingWarnings[0]?.skillFreshness).toBe("stale");
    expect(started.revalidationResults[0]?.revalidation.skillFreshness).toBe("stale");

    const first = await controller.onBeforeAgentStart({ prompt: "book" });
    expect(first?.warningShown).toBe(true);
    expect(first?.warning?.reason).toBe("stale_skill");
    expect(first?.warning?.skillFreshness).toBe("stale");
    expect(first?.withholdGuidance).toBe(true);
    expect(first?.withheldGuidance).toBe(true);
    expect(first?.message?.content).toContain("[continuity warning");
    expect(first?.acknowledgeOutcome?.status).toBe("ok");
    expect(controller.withheldGuidance).toBe(true);

    const second = await controller.onBeforeAgentStart({ prompt: "book again" });
    expect(second?.warningShown).toBe(false);
    expect(second?.message).toBeUndefined();
    expect(second?.warning).toBeNull();
    expect(second?.withholdGuidance).toBe(true);
    expect(second?.withheldGuidance).toBe(true);

    // Even after reload of the acknowledged warning, stale guidance stays withheld.
    const fresh = new PiInstalledContinuityController({
      homeDir: home,
      cwd: project,
      env: {},
      now: () => NOW,
    });
    expect(
      (
        await fresh.onSessionStart({
          sessionId: SESSION,
          reason: "resume",
        })
      ).status,
    ).toBe("ok");
    const freshBefore = await fresh.onBeforeAgentStart({ prompt: "book" });
    expect(freshBefore?.warningShown).toBe(false);
    expect(freshBefore?.message).toBeUndefined();
    expect(freshBefore?.withholdGuidance).toBe(true);
    expect(freshBefore?.withheldGuidance).toBe(true);

    // Changed evidence marks the decision not current and still withholds.
    const changeServer = new StubDaemon();
    await changeServer.start();
    const changeHome = makeTempDir("cortex-p58-home-");
    const changeProject = makeTempDir("cortex-p58-project-");
    writeIdentity(changeProject);
    changeServer.seed(seedCheckpoint(), 1, {
      evidenceHash: sha256Hex("workshop allowance is now two hours"),
    });
    writeProfile(changeHome, { url: changeServer.url });
    const changed = new PiInstalledContinuityController({
      homeDir: changeHome,
      cwd: changeProject,
      env: {},
      now: () => NOW,
    });
    const changedStart = await changed.onSessionStart({
      sessionId: SESSION,
      reason: "startup",
    });
    expect(changedStart.status).toBe("ok");
    if (changedStart.status !== "ok") throw new Error("expected ok");
    expect(changedStart.pendingWarnings[0]?.decisionCurrent).toBe(false);
    expect(changedStart.pendingWarnings[0]?.skillFreshness).toBe("stale");
    const changedBefore = await changed.onBeforeAgentStart({ prompt: "book" });
    expect(changedBefore?.warningShown).toBe(true);
    expect(changedBefore?.warning?.reason).toBe("withdrawn_or_changed");
    expect(changedBefore?.withholdGuidance).toBe(true);
    expect(changedBefore?.message?.content).toContain(
      `sources=${EVIDENCE_ID}#${HASH_CURRENT.slice(0, 8)}`,
    );
  });

  test("task handoff and compaction append refs-only signed checkpoints with visible failure diagnostics", async () => {
    const server = new StubDaemon();
    await server.start();
    const home = makeTempDir("cortex-p58-home-");
    const project = makeTempDir("cortex-p58-project-");
    const identity = writeIdentity(project);
    server.expectedPublicKey = identity.publicKeyPem;
    const config = writeProfile(home, { url: server.url });
    const statePath = cursorPathFrom(home, config);

    const controller = new PiInstalledContinuityController({
      homeDir: home,
      cwd: project,
      env: {},
      now: () => NOW,
    });
    const started = await controller.onSessionStart({
      sessionId: SESSION,
      reason: "startup",
    });
    expect(started.status).toBe("ok");

    const compacted = await controller.onSessionBeforeCompact({
      sessionId: SESSION,
      branchEntries: [
        {
          type: "message",
          message: {
            role: "user",
            content: "TOP SECRET BRANCH TEXT must not leak into the checkpoint",
          },
        },
      ],
      reason: "threshold",
      sourceRefs: [
        {
          evidenceId: EVIDENCE_ID,
          contentHash: HASH_CURRENT,
          beliefId: BELIEF_ID,
        },
      ],
    });
    expect(compacted.status).toBe("ok");
    if (compacted.status !== "ok") throw new Error("expected ok compaction append");
    expect(compacted.kind).toBe("session_before_compact");
    expect(compacted.appended).toBe(true);
    expect(server.appendRequests).toHaveLength(1);
    const compactBody = server.appendRequests[0] as ContinuityAppendRequest;
    const compactCheckpoint = compactBody.checkpoint;
    expect(compactCheckpoint.schema).toBe(CONTINUITY_SCHEMA);
    expect(compactCheckpoint.scopeId).toBe(SCOPE);
    expect(compactCheckpoint.sessionId).toBe(SESSION);
    expect(compactCheckpoint.sender).toBe(PRINCIPAL);
    expect(compactCheckpoint.actor).toBe(PRINCIPAL);
    expect(compactCheckpoint.recipient).toBe(SENDER);
    expect(compactCheckpoint.sequence).toBe(1);
    expect(compactCheckpoint.priorSequence).toBe(0);
    expect(compactCheckpoint.sourceRefs).toEqual([
      {
        scopeId: SCOPE,
        evidenceId: EVIDENCE_ID,
        contentHash: HASH_CURRENT,
        beliefId: BELIEF_ID,
      },
    ]);
    expect(compactCheckpoint.capture).toBeUndefined();
    expect(compactCheckpoint.captureCommitment).toBeNull();
    expect(compactCheckpoint.turnId).toContain(TASK_KEY);
    expect(compactCheckpoint.turnId).toContain("compact");
    expect(verifyContinuityCheckpointSignature(compactCheckpoint, identity.publicKeyPem)).toBe(true);
    expect(JSON.stringify(compactBody)).not.toContain("TOP SECRET BRANCH TEXT");
    expect(compactBody).not.toHaveProperty("capture");

    const handoff = await controller.onTaskHandoff({
      sessionId: SESSION,
      sourceRefs: [
        {
          evidenceId: "ev_handoff_revision",
          contentHash: sha256Hex("handoff revision marker"),
        },
      ],
      beliefIds: ["bel_task_revision"],
      revisionIds: ["rev-handoff-7"],
    });
    expect(handoff.status).toBe("ok");
    if (handoff.status !== "ok") throw new Error("expected ok handoff append");
    expect(handoff.kind).toBe("task_handoff");
    expect(handoff.appended).toBe(true);
    expect(server.appendRequests).toHaveLength(2);
    const handoffCheckpoint = (
      server.appendRequests[1] as ContinuityAppendRequest
    ).checkpoint;
    expect(handoffCheckpoint.sequence).toBe(2);
    expect(handoffCheckpoint.priorSequence).toBe(1);
    expect(handoffCheckpoint.turnId).toContain(TASK_KEY);
    expect(handoffCheckpoint.turnId).toContain("handoff");
    expect(handoffCheckpoint.capture).toBeUndefined();
    expect(handoffCheckpoint.captureCommitment).toBeNull();
    expect(
      handoffCheckpoint.sourceRefs.some(
        (ref) =>
          ref.evidenceId === "ev_handoff_revision" &&
          ref.contentHash === sha256Hex("handoff revision marker"),
      ),
    ).toBe(true);
    expect(
      handoffCheckpoint.sourceRefs.some(
        (ref) => ref.beliefId === "bel_task_revision",
      ),
    ).toBe(true);
    expect(
      verifyContinuityCheckpointSignature(handoffCheckpoint, identity.publicKeyPem),
    ).toBe(true);

    // A failed append stays visible in diagnostics while local state remains valid.
    const beforeFailure = readFileSync(statePath, "utf8");
    server.appendFailuresRemaining = 2;
    const failed = await controller.onSessionBeforeCompact({
      sessionId: SESSION,
      branchEntries: [{ message: { role: "user", content: "failing compaction" } }],
      reason: "overflow",
      sourceRefs: [
        {
          evidenceId: "ev_failed_compaction",
          contentHash: sha256Hex("failed compaction revision"),
        },
      ],
    });
    expect(failed.status).toBe("rejected");
    if (failed.status !== "rejected") throw new Error("expected rejected append");
    expect(failed.code).toBe("continuity.interrupted");
    expect(failed.retryable).toBe(true);
    expect(
      controller.diagnostics.some(
        (entry) =>
          entry.operation === "session_before_compact" &&
          entry.status === "degraded" &&
          entry.code === "continuity.interrupted",
      ),
    ).toBe(true);
    expect(readFileSync(statePath, "utf8")).toBe(beforeFailure);
    expect(() => JSON.parse(readFileSync(statePath, "utf8"))).not.toThrow();

    // The exact retry (same turn key) settles idempotently once the daemon is back.
    server.appendFailuresRemaining = 0;
    const retried = await controller.onSessionBeforeCompact({
      sessionId: SESSION,
      branchEntries: [{ message: { role: "user", content: "failing compaction" } }],
      reason: "overflow",
      sourceRefs: [
        {
          evidenceId: "ev_failed_compaction",
          contentHash: sha256Hex("failed compaction revision"),
        },
      ],
    });
    expect(retried.status).toBe("ok");
    if (retried.status !== "ok") throw new Error("expected retry ok");
    expect(retried.result.ack.sequence).toBe(3);
    expect(() => JSON.parse(readFileSync(statePath, "utf8"))).not.toThrow();
  });

  test("legacy 404 daemon and unreachable daemon degrade with typed outcomes and no local corruption", async () => {
    const legacyServer = new StubDaemon({ legacy: true });
    await legacyServer.start();
    const home = makeTempDir("cortex-p58-home-");
    const project = makeTempDir("cortex-p58-project-");
    writeIdentity(project);
    writeProfile(home, { url: legacyServer.url });
    const legacy = new PiInstalledContinuityController({
      homeDir: home,
      cwd: project,
      env: {},
      now: () => NOW,
    });
    const legacyStart = await legacy.onSessionStart({
      sessionId: SESSION,
      reason: "startup",
    });
    expect(legacyStart.status).toBe("unsupported");
    if (legacyStart.status !== "unsupported") throw new Error("expected unsupported");
    expect(legacyStart.reason).toBe("older_daemon");
    expect(legacyStart.supportedSchema).toBe(CONTINUITY_SCHEMA);
    expect(legacyStart.acknowledged).toBe(false);
    expect(legacyServer.resumeRequests).toHaveLength(0);
    expect(legacyServer.ackRequests).toHaveLength(0);
    expect(await legacy.onBeforeAgentStart({ prompt: "book" })).toBeUndefined();
    const legacyCompact = await legacy.onSessionBeforeCompact({
      sessionId: SESSION,
      branchEntries: [{ message: { role: "user", content: "legacy compaction" } }],
      reason: "manual",
    });
    expect(legacyCompact.status).toBe("unsupported");
    if (legacyCompact.status === "unsupported") {
      expect(legacyCompact.reason).toBe("older_daemon");
    }
    expect(legacyServer.appendRequests).toHaveLength(0);
    expect(
      legacy.diagnostics.some(
        (entry) => entry.operation === "capabilities" && entry.status === "unsupported",
      ),
    ).toBe(true);
    if (existsSync(defaultStatePath(home))) {
      expect(() => JSON.parse(readFileSync(defaultStatePath(home), "utf8"))).not.toThrow();
    }

    const deadServer = new StubDaemon();
    await deadServer.start();
    const deadHome = makeTempDir("cortex-p58-dead-home-");
    const deadProject = makeTempDir("cortex-p58-dead-project-");
    writeIdentity(deadProject);
    writeProfile(deadHome, { url: deadServer.url });
    await deadServer.close();
    const unreachable = new PiInstalledContinuityController({
      homeDir: deadHome,
      cwd: deadProject,
      env: {},
      now: () => NOW,
    });
    const deadStart = await unreachable.onSessionStart({
      sessionId: SESSION,
      reason: "startup",
    });
    expect(deadStart.status).toBe("rejected");
    if (deadStart.status !== "rejected") throw new Error("expected rejected");
    expect(deadStart.code).toBe("continuity.interrupted");
    expect(deadStart.retryable).toBe(true);
    expect(deadStart.details?.kind).toBe("unreachable");
    expect(await unreachable.onBeforeAgentStart({ prompt: "book" })).toBeUndefined();
    const deadCompact = await unreachable.onSessionBeforeCompact({
      sessionId: SESSION,
      branchEntries: [{ message: { role: "user", content: "offline compact" } }],
      reason: "manual",
    });
    expect(deadCompact.status).toBe("rejected");
    if (deadCompact.status === "rejected") {
      expect(deadCompact.code).toBe("continuity.interrupted");
      expect(deadCompact.retryable).toBe(true);
    }
    expect(
      unreachable.diagnostics.some(
        (entry) => entry.operation === "capabilities" && entry.status === "degraded",
      ),
    ).toBe(true);
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CortexEngine,
  createRecipientGrantRequest,
  generateKeypair,
  sha256Hex,
  type ContinuityAppendRequest,
  type ContinuityTransport,
} from "@mocaos/cortex-core";
import { FakeContinuityTransport } from "../../../core/test/continuity-contract-fake.ts";
import { createCortexExtension } from "../src/index.ts";
import {
  PiInstalledContinuityController,
  loadPiContinuityProfile,
} from "../src/p58-installed-continuity.ts";

const NOW = 1_800_000_000_000;
const SCOPE = "scope:w108-l2";
const PI = "pi:l2-agent";
const HERMES = "hermes:l2-agent";
const TASK = "task:w108-l2";
const SESSION = TASK;
const HASH = sha256Hex("w108 lane2 committed evidence");
const REFS = [{ scopeId: SCOPE, evidenceId: "ev_w108_l2", contentHash: HASH }];
const principal = generateKeypair(PI, "agent");
const validGrant = createRecipientGrantRequest({
  scopeId: SCOPE,
  senderPrincipalId: PI,
  recipientPrincipalId: HERMES,
  taskKey: TASK,
  issuedAt: NOW,
  ttlMs: 60_000,
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

class RecordingTransport implements ContinuityTransport {
  readonly appendCalls: ContinuityAppendRequest[] = [];
  constructor(readonly inner: FakeContinuityTransport) {}
  capabilities() { return this.inner.capabilities(); }
  resume(r: Parameters<ContinuityTransport["resume"]>[0]) { return this.inner.resume(r); }
  append(r: ContinuityAppendRequest) {
    this.appendCalls.push(r);
    return this.inner.append(r);
  }
  acknowledge(r: Parameters<ContinuityTransport["acknowledge"]>[0]) { return this.inner.acknowledge(r); }
  feedback(r: Parameters<ContinuityTransport["feedback"]>[0]) { return this.inner.feedback(r); }
  deleteCapture(r: Parameters<ContinuityTransport["deleteCapture"]>[0]) { return this.inner.deleteCapture(r); }
}

function freshTransport(): RecordingTransport {
  return new RecordingTransport(
    new FakeContinuityTransport({
      now: () => NOW,
      grants: { [SCOPE]: [PI, HERMES] },
      publicKeys: { [PI]: principal.publicKeyPem },
    }),
  );
}

function profileSidecar(cursorPath?: string): Record<string, unknown> {
  return {
    enabled: true,
    url: "http://127.0.0.1:9",
    apiKey: "k",
    scopeId: SCOPE,
    principalId: PI,
    recipient: HERMES,
    taskKey: TASK,
    ...(cursorPath !== undefined ? { cursorPath } : {}),
  };
}

function controllerFor(
  transport: ContinuityTransport,
  home: string,
  cwd: string,
  sidecar: Record<string, unknown> = profileSidecar(),
) {
  return new PiInstalledContinuityController({
    homeDir: home,
    cwd,
    env: {},
    sidecar,
    principal,
    transport,
    now: () => NOW,
    logger: () => {},
  });
}

const readState = (cursorPath: string): Record<string, any> =>
  existsSync(cursorPath) ? JSON.parse(readFileSync(cursorPath, "utf8")) : {};

describe("Wave 108 lane 2 Pi cwd-free handoff state, empty cursor restart and zero-write negatives", () => {
  test("profile cursor path stays home-anchored across cwd changes", () => {
    const home = tempDir("w108-pi-home-");
    const projectA = tempDir("w108-pi-proj-a-");
    const projectB = tempDir("w108-pi-proj-b-");
    mkdirSync(join(home, ".cortex"), { recursive: true });
    writeFileSync(
      join(home, ".cortex", "pi-continuity.json"),
      JSON.stringify({
        enabled: true,
        url: "http://127.0.0.1:9",
        apiKey: "k",
        scopeId: SCOPE,
        principalId: PI,
        recipient: HERMES,
        taskKey: TASK,
      }),
    );
    const a = loadPiContinuityProfile({ homeDir: home, cwd: projectA, env: {} });
    const b = loadPiContinuityProfile({ homeDir: home, cwd: projectB, env: {} });
    const expected = join(home, ".cortex", "pi-continuity-cursor.json");
    expect(a.cursorPath).toBe(expected);
    expect(b.cursorPath).toBe(expected);
    expect(a.targetRecipient).toBe(HERMES);
    expect(b.taskKey).toBe(TASK);
  });

  test("empty cursor restart, cwd change and compaction persist versioned handoff state with exact turn/cursor/recipient/grantId", async () => {
    const transport = freshTransport();
    const home = tempDir("w108-pi-state-home-");
    const projectA = tempDir("w108-pi-state-a-");
    const projectB = tempDir("w108-pi-state-b-");
    const cursor = join(home, ".cortex", "pi-continuity-cursor.json");
    expect(existsSync(cursor)).toBe(false);
    const first = controllerFor(transport, home, projectA);
    expect((await first.onSessionStart({ sessionId: SESSION, reason: "startup" })).status).toBe("ok");
    const handoff = await first.onTaskHandoff({
      sessionId: SESSION,
      turnId: "turn:w108:persist",
      recipient: HERMES,
      sourceRefs: REFS,
      grant: validGrant,
      now: NOW,
    } as any);
    expect(handoff.status).toBe("ok");
    expect(transport.appendCalls).toHaveLength(1);
    const state = readState(cursor);
    expect(state.handoff).toMatchObject({
      schema: "cortex/cross-host-handoff-state@1",
      scopeId: SCOPE,
      taskKey: TASK,
      turnId: "turn:w108:persist",
      recipient: HERMES,
      grantId: validGrant.grantId,
      sequence: 1,
      status: "appended",
    });
    expect(JSON.stringify(state.handoff)).not.toContain(projectA);
    expect(state.appendInputs["turn:w108:persist"]?.turnId).toBe("turn:w108:persist");

    // Restart from another cwd with an empty cursor map in the sidecar state.
    const emptied = {
      ...state,
      cursor: null,
      cursors: {},
      lastSequenceBySession: {},
      appendInputs: {},
    };
    writeFileSync(cursor, `${JSON.stringify(emptied, null, 2)}\n`);
    const second = controllerFor(transport, home, projectB);
    expect((await second.onSessionStart({ sessionId: SESSION, reason: "resume" })).status).toBe("ok");
    const compacted = await second.onSessionBeforeCompact({
      sessionId: SESSION,
      turnId: "turn:w108:compact",
      recipient: HERMES,
      sourceRefs: [{ ...REFS[0], evidenceId: "ev_w108_l2_compact" }],
      branchEntries: [{ role: "assistant", content: "completed output" }],
      grant: validGrant,
      now: NOW,
    } as any);
    expect(compacted.status).toBe("ok");
    const after = readState(cursor);
    expect(after.handoff).toMatchObject({
      turnId: "turn:w108:compact",
      recipient: HERMES,
      grantId: validGrant.grantId,
      sequence: 2,
      status: "appended",
    });
    expect(after.appendInputs["turn:w108:compact"]?.recipient).toBe(HERMES);
    expect(JSON.stringify(after.handoff)).not.toContain(projectB);
  });

  test("missing/revoked grant and canceled output create ZERO checkpoint or handoff writes", async () => {
    const transport = freshTransport();
    const home = tempDir("w108-pi-neg-home-");
    const cursor = join(home, ".cortex", "pi-continuity-cursor.json");
    const controller = controllerFor(transport, home, home);
    expect((await controller.onSessionStart({ sessionId: SESSION, reason: "startup" })).status).toBe("ok");

    const missing = await controller.onTaskHandoff({
      sessionId: SESSION,
      turnId: "turn:missing-grant",
      recipient: HERMES,
      sourceRefs: REFS,
      grant: null,
      recipientGrant: null,
      now: NOW,
    } as any);
    expect(missing.status).not.toBe("ok");
    expect(transport.appendCalls).toHaveLength(0);
    expect(Object.keys(readState(cursor).appendInputs ?? {})).toEqual([]);

    const revoked = await controller.onSessionBeforeCompact({
      sessionId: SESSION,
      turnId: "turn:revoked-grant",
      recipient: HERMES,
      sourceRefs: REFS,
      branchEntries: [{ role: "user", content: "commit handoff" }],
      grant: { ...validGrant, revokedAt: NOW },
      now: NOW,
    } as any);
    expect(revoked.status).not.toBe("ok");
    expect(transport.appendCalls).toHaveLength(0);

    const canceled = await controller.onSessionBeforeCompact({
      sessionId: SESSION,
      turnId: "turn:canceled",
      recipient: HERMES,
      sourceRefs: REFS,
      branchEntries: [{ role: "assistant", content: "partial canceled output" }],
      grant: validGrant,
      aborted: true,
      cancelled: true,
      outcome: "cancelled",
      now: NOW,
    } as any);
    expect(canceled.status).not.toBe("ok");
    expect(transport.appendCalls).toHaveLength(0);
    expect(Object.keys(readState(cursor).appendInputs ?? {})).toEqual([]);
  });

  test("extension turn_end with aborted outcome records zero pi_turn evidence", async () => {
    const engine = new CortexEngine({ dbPath: ":memory:", now: () => NOW });
    try {
      const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
      const pi: any = {
        tools: new Map(),
        on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
          const list = handlers.get(event) ?? [];
          list.push(handler);
          handlers.set(event, list);
          return () => {};
        },
        registerTool() {},
        registerMcpServer() {},
        async emit(event: string, payload: unknown) {
          let result: unknown;
          for (const handler of handlers.get(event) ?? []) {
            const value = await handler(payload, { cwd: process.cwd() });
            if (value !== undefined) result = value;
          }
          return result;
        },
      };
      const factory = createCortexExtension({
        engine,
        principal: generateKeypair(PI, "agent"),
        cwd: homeDir(),
        scopeId: SCOPE,
        principalId: PI,
        logger: () => {},
        autoCapture: true,
        sessionTelemetry: false,
      });
      await factory(pi);
      await pi.emit("session_start", { reason: "startup" });
      await pi.emit("before_agent_start", {
        messageType: "user",
        prompt: "continue handoff",
        systemPrompt: "",
      });
      await pi.emit("turn_end", {
        turnIndex: 1,
        message: { role: "assistant", content: "partial canceled" },
        toolResults: [],
        entries: [],
        outcome: "aborted",
      });
      expect(
        engine.listEvidence(SCOPE).filter((entry) => entry.sourceClass === "pi_turn"),
      ).toHaveLength(0);
    } finally {
      engine.close();
    }
  });
});

function homeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "w108-pi-ext-"));
  dirs.push(dir);
  return dir;
}

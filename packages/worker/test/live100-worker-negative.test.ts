import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type EvidenceRecord,
} from "@mocaos/cortex-core";

import {
  SwarmCompilerWorker,
  WORKER_ORDER_KINDS,
  type CompilerLlmClient,
  type WorkerRunSummary,
} from "../src/index.ts";

const engines: CortexEngine[] = [];

afterEach(() => {
  while (engines.length > 0) engines.pop()?.close();
});

function setup() {
  let now = 5_000_000;
  const engine = new CortexEngine({ now: () => now });
  engines.push(engine);
  const human = generateKeypair("human:live100-worker-negative", "human");
  const worker = generateKeypair(
    "agent:live100-worker-negative",
    "agent",
    "machine-negative",
    "human:live100-worker-negative",
  );
  engine.registerPrincipal(human);
  engine.registerPrincipal(worker);
  return {
    engine,
    human,
    worker,
    scopeId: DEFAULT_PRIVATE_SCOPE_ID,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

interface MockCall {
  systemPrompt: string;
  userPrompt: string;
  maxTokens: number | undefined;
}

function recordingMock(): { client: CompilerLlmClient; calls: MockCall[] } {
  const calls: MockCall[] = [];
  const client: CompilerLlmClient = {
    model: "fixture-model",
    endpointLabel: "mock://live100-worker-negative",
    async completeJson(systemPrompt, userPrompt, maxTokens) {
      calls.push({ systemPrompt, userPrompt, maxTokens });
      return {
        json: {
          operations: [
            {
              operation: "add",
              kind: "fact",
              claimKey: "live100.worker.control",
              content: "SUPPORTED_ONLY_SENTENCE is compiled by the active control.",
              quotes: ["SUPPORTED_ONLY_SENTENCE is compiled by the active control."],
            },
          ],
        },
        usage: { inputTokens: 4, outputTokens: 4 },
      };
    },
  };
  return { client, calls };
}

async function record(
  engine: CortexEngine,
  signer: ReturnType<typeof generateKeypair>,
  scopeId: string,
  content: string,
): Promise<EvidenceRecord> {
  return engine.recordEvidence({ scopeId, content }, signer);
}

function expectUnclaimedOpen(engine: CortexEngine, orderId: string): void {
  const current = engine.getWorkOrder(orderId);
  expect(current?.status).toBe("open");
  expect(current?.generation).toBe(0);
  expect(current?.attempt).toBe(0);
  expect(current?.leaseOwner).toBeUndefined();
  expect(current?.leaseExpiresAt).toBeUndefined();
  expect(current?.failureCode).toBeUndefined();
  expect(current?.result).toBeUndefined();
}

function expectOnlySupportedCompiled(
  summary: WorkerRunSummary,
  llm: { calls: MockCall[] },
  supportedOrderId: string,
): void {
  expect(llm.calls).toHaveLength(1);
  expect(summary.processed).toBe(1);
  expect(summary.succeeded).toBe(1);
  expect(summary.failed).toBe(0);
  expect(summary.beliefsCreated).toBe(1);
  expect(summary.stopReason).toBe("completed");
  expect(summary.orderReceipts).toHaveLength(1);
  expect(summary.orderReceipts[0]?.workOrderId).toBe(supportedOrderId);
  expect(summary.orderReceipts[0]?.kind).toBe("extract_graph");
  expect(summary.orderReceipts[0]?.status).toBe("succeeded");
}

describe("live100 worker negative: legacy or unknown kind never reaches model compilation", () => {
  test("explicit compiler kinds are filtered before the page limit while the legacy default is preserved", async () => {
    const { engine, human, scopeId, advance } = setup();
    const legacy = engine.createWorkOrder(
      {
        scopeId,
        kind: "compile",
        operation: { instruction: "LEGACY_COMPILE_MARKER" },
      },
      human,
    );
    advance(10);
    const unknown = engine.createWorkOrder(
      {
        scopeId,
        kind: "custom.unknown_kind",
        operation: { instruction: "UNKNOWN_CUSTOM_MARKER" },
      },
      human,
    );
    advance(10);
    const reserved = engine.enqueueWorkIntent(
      scopeId,
      "learning.consolidate",
      "learning:live100-negative",
      1,
      human,
    );
    advance(10);
    const supported = engine.createWorkOrder(
      {
        scopeId,
        kind: "extract_graph",
        operation: { evidenceIds: ["evidence:supported"] },
      },
      human,
    );

    const firstFiltered = engine.listEligibleWorkOrders(scopeId, 1, WORKER_ORDER_KINDS);
    expect(firstFiltered.map((order) => order.id)).toEqual([supported.id]);
    expect(engine.listEligibleWorkOrders(scopeId, 10, WORKER_ORDER_KINDS).map((order) => order.id))
      .toEqual([supported.id]);

    const defaultIds = engine.listEligibleWorkOrders(scopeId, 10).map((order) => order.id);
    expect(defaultIds).toContain(legacy.id);
    expect(defaultIds).toContain(unknown.id);
    expect(defaultIds).toContain(supported.id);
    expect(defaultIds).not.toContain(reserved.id);
  });

  test("worker leaves legacy, unknown and reserved kinds open and compiles only the supported control", async () => {
    const { engine, human, worker, scopeId, advance } = setup();
    const legacyEvidence = await record(
      engine,
      human,
      scopeId,
      "LEGACY_ONLY_SENTENCE is never compiled by the ordinary worker.",
    );
    const supportedEvidence = await record(
      engine,
      human,
      scopeId,
      "SUPPORTED_ONLY_SENTENCE is compiled by the active control.",
    );

    const legacy = engine.createWorkOrder(
      {
        scopeId,
        kind: "compile",
        operation: {
          evidenceIds: [legacyEvidence.id],
          instruction: "LEGACY_COMPILE_MARKER",
        },
      },
      human,
    );
    advance(10);
    const unknown = engine.createWorkOrder(
      {
        scopeId,
        kind: "custom.unknown_kind",
        operation: {
          evidenceIds: [legacyEvidence.id],
          instruction: "UNKNOWN_CUSTOM_MARKER",
        },
      },
      human,
    );
    advance(10);
    const reserved = engine.enqueueWorkIntent(
      scopeId,
      "learning.consolidate",
      legacyEvidence.id,
      1,
      human,
    );
    advance(10);
    const supported = engine.createWorkOrder(
      {
        scopeId,
        kind: "extract_graph",
        operation: { evidenceIds: [supportedEvidence.id] },
      },
      human,
    );

    const llm = recordingMock();
    const compiler = new SwarmCompilerWorker({
      engine,
      signer: worker,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      maxOrdersPerRun: 1,
      maxRetriesPerOrder: 0,
      maxTokensPerRun: 100_000,
    });

    const summary = await compiler.runOnce();
    expectOnlySupportedCompiled(summary, llm, supported.id);

    const prompts = llm.calls
      .map((call) => `${call.systemPrompt}\n${call.userPrompt}`)
      .join("\n");
    expect(prompts).toContain("SUPPORTED_ONLY_SENTENCE");
    expect(prompts).not.toContain("LEGACY_ONLY_SENTENCE");
    expect(prompts).not.toContain("LEGACY_COMPILE_MARKER");
    expect(prompts).not.toContain("UNKNOWN_CUSTOM_MARKER");

    expect(engine.getWorkOrder(supported.id)?.status).toBe("done");
    expect(engine.getWorkOrder(supported.id)?.result).toBeDefined();
    expectUnclaimedOpen(engine, legacy.id);
    expectUnclaimedOpen(engine, unknown.id);
    expectUnclaimedOpen(engine, reserved.id);

    const second = await compiler.runOnce();
    expect(second.processed).toBe(0);
    expect(second.succeeded).toBe(0);
    expect(second.failed).toBe(0);
    expect(second.beliefsCreated).toBe(0);
    expect(second.orderReceipts).toHaveLength(0);
    expect(llm.calls).toHaveLength(1);
    expectUnclaimedOpen(engine, legacy.id);
    expectUnclaimedOpen(engine, unknown.id);
    expectUnclaimedOpen(engine, reserved.id);
  });

  test("a queue containing only legacy and unknown kinds produces no claims and no model calls", async () => {
    const { engine, human, worker, scopeId, advance } = setup();
    const evidence = await record(
      engine,
      human,
      scopeId,
      "LEGACY_ONLY_SENTENCE is never compiled by the ordinary worker.",
    );
    const legacy = engine.createWorkOrder(
      {
        scopeId,
        kind: "compile",
        operation: { evidenceIds: [evidence.id], instruction: "LEGACY_COMPILE_MARKER" },
      },
      human,
    );
    advance(10);
    const unknown = engine.createWorkOrder(
      {
        scopeId,
        kind: "custom.unknown_kind",
        operation: { evidenceIds: [evidence.id], instruction: "UNKNOWN_CUSTOM_MARKER" },
      },
      human,
    );
    advance(10);
    const reserved = engine.enqueueWorkIntent(
      scopeId,
      "learning.consolidate",
      evidence.id,
      1,
      human,
    );

    const llm = recordingMock();
    const summary = await new SwarmCompilerWorker({
      engine,
      signer: worker,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      maxOrdersPerRun: 5,
      maxRetriesPerOrder: 0,
      maxTokensPerRun: 100_000,
    }).runOnce();

    expect(llm.calls).toHaveLength(0);
    expect(summary.processed).toBe(0);
    expect(summary.succeeded).toBe(0);
    expect(summary.failed).toBe(0);
    expect(summary.beliefsCreated).toBe(0);
    expect(summary.orderReceipts).toHaveLength(0);
    expectUnclaimedOpen(engine, legacy.id);
    expectUnclaimedOpen(engine, unknown.id);
    expectUnclaimedOpen(engine, reserved.id);
  });

  test("matched control: the supported compiler kind does reach one model call and publish", async () => {
    const { engine, human, worker, scopeId } = setup();
    const evidence = await record(
      engine,
      human,
      scopeId,
      "SUPPORTED_ONLY_SENTENCE is compiled by the active control.",
    );
    const supported = engine.createWorkOrder(
      {
        scopeId,
        kind: "extract_graph",
        operation: { evidenceIds: [evidence.id] },
      },
      human,
    );

    const llm = recordingMock();
    const summary = await new SwarmCompilerWorker({
      engine,
      signer: worker,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      maxOrdersPerRun: 1,
      maxRetriesPerOrder: 0,
      maxTokensPerRun: 100_000,
    }).runOnce();

    expectOnlySupportedCompiled(summary, llm, supported.id);
    expect(engine.getWorkOrder(supported.id)?.status).toBe("done");
    expect(engine.getWorkOrder(supported.id)?.result).toBeDefined();
    expect(engine.listBeliefs(scopeId).some((belief) => belief.claimKey === "live100.worker.control"))
      .toBe(true);
  });
});

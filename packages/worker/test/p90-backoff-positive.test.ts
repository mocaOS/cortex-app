import { afterEach, describe, expect, test } from "bun:test";
import { CortexEngine, DEFAULT_PRIVATE_SCOPE_ID, generateKeypair, type CortexError } from "@mocaos/cortex-core";
import { CompilerLlmError, SwarmCompilerWorker } from "../src/index.ts";

const engines: CortexEngine[] = [];
afterEach(() => { while (engines.length > 0) engines.pop()?.close(); });

function setup() {
  let now = 1_000_000;
  const engine = new CortexEngine({ now: () => now });
  engines.push(engine);
  const human = generateKeypair("human:p90", "human");
  const worker = generateKeypair("agent:p90-worker", "agent", "machine-1", "human:p90");
  const other = generateKeypair("agent:p90-other", "agent", "machine-2", "human:p90");
  for (const p of [human, worker, other]) engine.registerPrincipal(p);
  return { engine, human, worker, other, scopeId: DEFAULT_PRIVATE_SCOPE_ID, advance: (ms: number) => { now += ms; } };
}
function codeOf(fn: () => unknown): string {
  try { fn(); return ""; } catch (err) { return (err as CortexError).code; }
}

describe("work order backoff after transient failures", () => {
  test("waits 1s then 4s, allows three attempts, then terminal failed", () => {
    const { engine, human, worker, scopeId, advance } = setup();
    const order = engine.enqueueWorkIntent(scopeId, "compile", "target:a", 1, human);
    expect(engine.listEligibleWorkOrders(scopeId, 10).map((o) => o.id)).toEqual([order.id]);
    const first = engine.claimWorkOrder(order.id, worker, 60_000);
    expect(first.generation).toBe(1);
    expect(first.status).toBe("claimed");
    const failed1 = engine.failWorkOrder(order.id, worker, "model.transient", true, first.generation);
    expect(failed1.attempt).toBe(1);
    expect(failed1.status).toBe("open");
    expect(failed1.failureCode).toBe("model.transient");
    expect(failed1.nextEligibleAt).toBe(failed1.updatedAt + 1_000);
    advance(999);
    expect(engine.listEligibleWorkOrders(scopeId, 10)).toHaveLength(0);
    expect(codeOf(() => engine.claimWorkOrder(order.id, worker))).toBe("work_order.already_claimed");
    advance(1);
    expect(engine.listEligibleWorkOrders(scopeId, 10)).toHaveLength(1);
    const second = engine.claimWorkOrder(order.id, worker, 60_000);
    expect(second.generation).toBe(2);
    const failed2 = engine.failWorkOrder(order.id, worker, "model.transient", true, second.generation);
    expect(failed2.attempt).toBe(2);
    expect(failed2.nextEligibleAt).toBe(failed2.updatedAt + 4_000);
    advance(3_999);
    expect(engine.listEligibleWorkOrders(scopeId, 10)).toHaveLength(0);
    advance(1);
    expect(engine.listEligibleWorkOrders(scopeId, 10)).toHaveLength(1);
    const third = engine.claimWorkOrder(order.id, worker, 60_000);
    expect(third.generation).toBe(3);
    const terminal = engine.failWorkOrder(order.id, worker, "model.transient", true, third.generation);
    expect(terminal.attempt).toBe(3);
    expect(terminal.status).toBe("failed");
    expect(terminal.failureCode).toBe("model.transient");
    expect(terminal.nextEligibleAt).toBeUndefined();
    advance(60_000);
    expect(engine.listEligibleWorkOrders(scopeId, 10)).toHaveLength(0);
    expect(codeOf(() => engine.claimWorkOrder(order.id, worker))).toBe("work_order.already_claimed");
  });
  test("expired claims and stale generations are fenced; permanent failure is terminal", () => {
    const { engine, human, worker, other, scopeId, advance } = setup();
    const order = engine.enqueueWorkIntent(scopeId, "compile", "target:b", 1, human);
    const first = engine.claimWorkOrder(order.id, worker, 1_000);
    expect(codeOf(() => engine.failWorkOrder(order.id, other, "model.transient", true, first.generation))).toBe("work_order.not_lease_owner");
    advance(1_000);
    expect(codeOf(() => engine.failWorkOrder(order.id, worker, "model.transient", true, first.generation))).toBe("work_order.stale_lease");
    const reclaimed = engine.claimWorkOrder(order.id, worker, 1_000);
    expect(reclaimed.generation).toBe(2);
    expect(codeOf(() => engine.failWorkOrder(order.id, worker, "model.transient", true, 1))).toBe("work_order.stale_lease");
    const failed = engine.failWorkOrder(order.id, worker, "policy.permanent", false, reclaimed.generation);
    expect(failed.status).toBe("failed");
    expect(failed.failureCode).toBe("policy.permanent");
    expect(failed.nextEligibleAt).toBeUndefined();
    advance(60_000);
    expect(engine.listEligibleWorkOrders(scopeId, 10)).toHaveLength(0);
  });
});

describe("p90 worker failure classification", () => {
  function throwingClient(factory: () => unknown) {
    let calls = 0;
    return {
      calls: () => calls,
      client: {
        model: "fixture-model",
        endpointLabel: "mock://fixture",
        async completeJson() {
          calls += 1;
          throw factory();
        },
      },
    };
  }

  let sequence = 0;
  async function seedOrder(engine: CortexEngine, human: ReturnType<typeof generateKeypair>, scopeId: string, kind = "extract_graph") {
    const evidence = await engine.recordEvidence({ scopeId, content: "Workers classify failures honestly." }, human);
    sequence += 1;
    return engine.createWorkOrder(
      { scopeId, kind, operation: { evidenceIds: [evidence.id], sequence } },
      human,
    );
  }

  test("unsupported order kinds stay open without claim or model call", async () => {
    const { engine, human, worker, scopeId } = setup();
    const order = await seedOrder(engine, human, scopeId, "unsupported_kind");
    const llm = throwingClient(() => new Error("must not be called"));
    const summary = await new SwarmCompilerWorker({
      engine,
      signer: worker,
      llm: llm.client,
      scopeId,
      maxRetriesPerOrder: 2,
    }).runOnce();
    expect(summary.processed).toBe(0);
    expect(summary.orderReceipts).toEqual([]);
    expect(llm.calls()).toBe(0);
    expect(engine.getWorkOrder(order.id)).toMatchObject({
      status: "open",
      generation: 0,
      attempt: 0,
    });
    expect(engine.getWorkOrder(order.id)?.leaseOwner).toBeUndefined();
    expect(engine.getWorkOrder(order.id)?.failureCode).toBeUndefined();
    expect(engine.getWorkOrder(order.id)?.nextEligibleAt).toBeUndefined();
  });

  test("permanent LLM errors fail terminally on the first call", async () => {
    const { engine, human, worker, scopeId } = setup();
    const failures: Array<() => unknown> = [
      () => new CompilerLlmError("llm.http_error", "bad request", { status: 400 }),
      () => new CompilerLlmError("llm.http_error", "unauthorized", { status: 401 }),
      () => new CompilerLlmError("llm.http_error", "forbidden", { status: 403 }),
      () => new CompilerLlmError("llm.http_error", "not found", { status: 404 }),
      () => new CompilerLlmError("llm.invalid_model", "bad model"),
      () => new CompilerLlmError("llm.auth_error", "bad key"),
      () => new CompilerLlmError("llm.content_policy", "blocked"),
    ];
    for (const failure of failures) {
      const order = await seedOrder(engine, human, scopeId);
      const llm = throwingClient(failure);
      await new SwarmCompilerWorker({
        engine,
        signer: worker,
        llm: llm.client,
        scopeId,
        maxRetriesPerOrder: 2,
      }).runOnce();
      expect(llm.calls()).toBe(1);
      expect(engine.getWorkOrder(order.id)).toMatchObject({ status: "failed" });
      expect(engine.getWorkOrder(order.id)?.nextEligibleAt).toBeUndefined();
    }
  });

  test("cancellation errors cancel the held lease instead of retrying or backing off", async () => {
    const { engine, human, worker, scopeId } = setup();
    const cancellations: Array<() => unknown> = [
      () => new CompilerLlmError("llm.aborted", "aborted"),
      () => {
        const error = new Error("aborted");
        error.name = "AbortError";
        return error;
      },
    ];
    for (const failure of cancellations) {
      const order = await seedOrder(engine, human, scopeId);
      const llm = throwingClient(failure);
      await new SwarmCompilerWorker({
        engine,
        signer: worker,
        llm: llm.client,
        scopeId,
        maxRetriesPerOrder: 2,
      }).runOnce();
      expect(llm.calls()).toBe(1);
      expect(engine.getWorkOrder(order.id)).toMatchObject({ status: "cancelled" });
      expect(engine.getWorkOrder(order.id)?.result).toBeUndefined();
    }
  });

  test("transient HTTP/network and malformed-output failures retry then schedule durable backoff", async () => {
    const { engine, human, worker, scopeId } = setup();
    const transient: Array<{ code: string; make: () => unknown }> = [
      { code: "llm.http_error", make: () => new CompilerLlmError("llm.http_error", "rate limited", { status: 429 }) },
      { code: "llm.http_error", make: () => new CompilerLlmError("llm.http_error", "unavailable", { status: 503 }) },
      { code: "llm.timeout", make: () => new CompilerLlmError("llm.timeout", "timed out") },
      { code: "llm.transport_error", make: () => new CompilerLlmError("llm.transport_error", "network reset") },
      { code: "worker.invalid_llm_output", make: () => ({ json: {}, usage: { inputTokens: 1, outputTokens: 1 } }) },
    ];
    for (const failure of transient) {
      const order = await seedOrder(engine, human, scopeId);
      let calls = 0;
      const llm = {
        model: "fixture-model",
        endpointLabel: "mock://fixture",
        async completeJson() {
          calls += 1;
          const result = failure.make();
          if (result instanceof Error) throw result;
          return result as { json: unknown; usage: { inputTokens: number; outputTokens: number } };
        },
      };
      await new SwarmCompilerWorker({
        engine,
        signer: worker,
        llm,
        scopeId,
        maxRetriesPerOrder: 1,
      }).runOnce();
      expect(calls).toBe(2);
      expect(engine.getWorkOrder(order.id)).toMatchObject({
        status: "open",
        failureCode: failure.code,
        nextEligibleAt: engine.now() + 1_000,
      });
    }
  });
});

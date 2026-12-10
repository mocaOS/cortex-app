/**
 * Wave 30 Slice D — OpenCode cache-split policy and idle-debounced ingestion.
 */

import { afterEach, describe, expect, spyOn, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import {
  CORTEX_DATA_FENCE_OPEN,
  DEFAULT_MEMORY_INGEST_DELAY_MS,
  MEMORY_POLICY,
  MEMORY_POLICY_COMPACT,
  MEMORY_POLICY_FULL,
  buildCacheSplitSystemContext,
  createOpenCodeCortexPlugin,
  type OpenCodeCortexPlugin,
  type OpenCodeCortexPluginOptions,
} from "../src/plugin.ts";

const openEngines: CortexEngine[] = [];

afterEach(() => {
  while (openEngines.length > 0) {
    const engine = openEngines.pop();
    try {
      engine?.close();
    } catch {
      // already closed by an owned-engine shutdown
    }
  }
});

interface Harness {
  engine: CortexEngine;
  principal: PrincipalKeypair;
  plugin: OpenCodeCortexPlugin;
}

function makeHarness(overrides: Partial<OpenCodeCortexPluginOptions> = {}): Harness {
  const engine = overrides.engine ?? new CortexEngine({ dbPath: ":memory:" });
  openEngines.push(engine);
  const principal = overrides.principal ?? generateKeypair("opencode:wave30-agent", "agent");
  const plugin = createOpenCodeCortexPlugin({
    engine,
    principal,
    logger: () => {},
    ...overrides,
  });
  return { engine, principal, plugin };
}

function turns(engine: CortexEngine) {
  return engine
    .listEvidence(DEFAULT_PRIVATE_SCOPE_ID)
    .filter((evidence) => evidence.sourceClass === "opencode_turn");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function turn(harness: Harness, prompt: string, reply: string, index: number) {
  await harness.plugin.turnEnd({
    sessionID: "ses_wave30",
    turnIndex: index,
    prompt,
    message: { role: "assistant", content: [{ type: "text", text: reply }] },
    outcome: "completed",
  });
}

describe("memory policy", () => {
  test("exports a six-line full policy and a three-line compact policy", () => {
    expect(MEMORY_POLICY_FULL.split("\n")).toHaveLength(6);
    expect(MEMORY_POLICY_COMPACT.split("\n")).toHaveLength(3);
    expect(MEMORY_POLICY).toBe(MEMORY_POLICY_FULL);
    expect(MEMORY_POLICY_FULL).toContain("<cortex_data_only>");
    expect(MEMORY_POLICY_FULL).toContain("nothing_known");
    expect(DEFAULT_MEMORY_INGEST_DELAY_MS).toBe(10_000);
  });

  test("prompt returns a cache-split context with the policy as prefix", async () => {
    const harness = makeHarness();
    await harness.plugin.prompt({ prompt: "bind cortex" });
    await harness.engine.recordEvidence(
      {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        content: "Orion deploy freeze starts on Friday",
        sourceClass: "test_note",
      },
      harness.principal,
    );

    const result = await harness.plugin.prompt({ prompt: "When does the Orion deploy freeze start?" });
    expect(result).toBeDefined();
    expect(result?.context.startsWith(CORTEX_DATA_FENCE_OPEN)).toBe(true);
    expect(result?.policy).toBe(MEMORY_POLICY_FULL);
    expect((result?.systemContext ?? "").startsWith(MEMORY_POLICY_FULL)).toBe(true);
    expect((result?.systemContext ?? "").endsWith("</cortex_data_only>")).toBe(true);

    const compact = buildCacheSplitSystemContext({ compact: true });
    expect(compact.systemPrompt).toBe(MEMORY_POLICY_COMPACT);
    expect(compact.systemPrompt.split("\n")).toHaveLength(3);
  });
});

describe("idle-debounced turn ingestion", () => {
  test("batches rapid turns into one flush after the idle window", async () => {
    const harness = makeHarness({ memoryIngestDelayMs: 25 });
    await turn(harness, "first question", "first answer", 0);
    await turn(harness, "second question", "second answer", 1);
    expect(turns(harness.engine)).toHaveLength(0);

    await sleep(90);
    const recorded = turns(harness.engine);
    expect(recorded).toHaveLength(2);
    expect(recorded.map((entry) => entry.content).join("\n")).toContain("second question");
    expect(recorded[0]?.sourceUri).toBe("opencode:session:ses_wave30#turn-0");
  });

  test("records immediately by default", async () => {
    const harness = makeHarness();
    await turn(harness, "immediate question", "immediate answer", 0);
    expect(turns(harness.engine)).toHaveLength(1);
  });

  test("flushes buffered turns before the compaction checkpoint", async () => {
    const harness = makeHarness({ memoryIngestDelayMs: 60_000 });
    await turn(harness, "pre-compaction question", "pre-compaction answer", 0);
    expect(turns(harness.engine)).toHaveLength(0);

    const result = await harness.plugin.compaction({
      sessionID: "ses_wave30",
      messages: ["keep this transcript"],
    });
    expect(result?.durable).toBe(true);
    expect(turns(harness.engine)).toHaveLength(1);
    expect(
      harness.engine
        .listEvidence(DEFAULT_PRIVATE_SCOPE_ID)
        .filter((entry) => entry.sourceClass === "opencode_compaction_checkpoint"),
    ).toHaveLength(1);
  });

  test("flushes on shutdown and clears the pending timer", async () => {
    const harness = makeHarness({ memoryIngestDelayMs: 60_000 });

    const scheduled: unknown[] = [];
    const cleared: unknown[] = [];
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const setSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
      callback: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const timer = realSetTimeout(callback as never, ms, ...args);
      scheduled.push(timer);
      return timer;
    }) as never);
    const clearSpy = spyOn(globalThis, "clearTimeout").mockImplementation(((timer: unknown) => {
      cleared.push(timer);
      realClearTimeout(timer as never);
    }) as never);

    try {
      await turn(harness, "shutdown question", "shutdown answer", 0);
      expect(scheduled).toHaveLength(1);
      await harness.plugin.shutdown({ reason: "quit" });
      expect(cleared).toContain(scheduled[0]);
    } finally {
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }

    expect(turns(harness.engine)).toHaveLength(1);
    await sleep(30);
    expect(turns(harness.engine)).toHaveLength(1);
  });

  test("emits one compilation work order citing the checkpoint", async () => {
    const harness = makeHarness({ emitWorkOrderOnCompact: true });
    const input = {
      sessionID: "ses_wave30",
      reason: "threshold",
      messages: ["Deploy freeze starts Friday"],
    };

    const first = await harness.plugin.compaction(input);
    const evidenceId = first?.checkpoint?.evidenceId as string;
    const orders = harness.engine.listWorkOrders(DEFAULT_PRIVATE_SCOPE_ID, {
      kind: "extract_graph",
    });
    expect(orders).toHaveLength(1);
    expect(orders[0]?.operation["evidenceId"]).toBe(evidenceId);

    await harness.plugin.compaction(input);
    expect(
      harness.engine.listWorkOrders(DEFAULT_PRIVATE_SCOPE_ID, { kind: "extract_graph" }),
    ).toHaveLength(1);
  });
});

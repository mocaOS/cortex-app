/**
 * W54 §6.1 Pi lifecycle driver controls.
 *
 * Positive controls drive the real `createCortexExtension()` callbacks through
 * switch, compaction and durable checkpoint observation, capturing exact event
 * order. Negative controls prove cancellation stops the switch/compaction,
 * empty compactions do not emit phantom checkpoints, stopped drivers refuse
 * lifecycle operations, and the fake sink rejects changed payloads while
 * keeping duplicate delivery idempotent.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type EvidenceRecord,
} from "@mocaos/cortex-core";

import { createCortexExtension } from "../src/index.ts";

import {
  FakeContinuitySink,
  PiDriverError,
  PiLifecycleDriver,
  checkpointDelivery,
  type CheckpointDeliveryRoute,
  type DriverExtensionFactory,
  type PiCheckpointCallback,
  type PiCheckpointObservation,
  type SinkDeliveryResult,
} from "./continuity-driver.ts";

const NOW = 1_765_000_000_000;

const openEngines: CortexEngine[] = [];

afterEach(() => {
  while (openEngines.length > 0) {
    const engine = openEngines.pop();
    try {
      engine?.close();
    } catch {
      // already closed
    }
  }
});

function evidenceOfClass(engine: CortexEngine, sourceClass: string): EvidenceRecord[] {
  return engine
    .listEvidence(DEFAULT_PRIVATE_SCOPE_ID)
    .filter((record) => record.sourceClass === sourceClass);
}

function branchEntries(text: string): unknown[] {
  return [
    {
      type: "message",
      message: {
        role: "user",
        content: [{ type: "text", text: `Remember ${text}` }],
      },
    },
    {
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: `Noted ${text}.` }],
      },
    },
  ];
}

interface FixtureOptions {
  probeCancelSwitch?: () => boolean;
  probeCancelCompact?: () => boolean;
  onCheckpoint?: PiCheckpointCallback;
  initialSessionFile?: string;
}

function makeFixture(options: FixtureOptions = {}) {
  const engine = new CortexEngine({ dbPath: ":memory:", now: () => NOW });
  openEngines.push(engine);
  const principal = generateKeypair("pi:p54-agent", "agent");
  const logs: string[] = [];
  const probeEvents: string[] = [];
  let probeInstance = 0;

  const probeFactory: DriverExtensionFactory = (pi) => {
    probeInstance += 1;
    const instance = probeInstance;
    pi.on("session_start", (event) => {
      probeEvents.push(`start:${instance}:${event.reason}`);
    });
    pi.on("session_before_switch", (event) => {
      probeEvents.push(`before-switch:${instance}:${event.reason}`);
      return options.probeCancelSwitch?.() === true ? { cancel: true } : undefined;
    });
    pi.on("session_before_compact", (event) => {
      probeEvents.push(`before-compact:${instance}:${event.reason}`);
      return options.probeCancelCompact?.() === true ? { cancel: true } : undefined;
    });
    pi.on("session_compact", (event) => {
      probeEvents.push(`compact:${instance}:${event.reason}`);
    });
    pi.on("session_compact_failed", (event) => {
      probeEvents.push(`compact-failed:${instance}:${event.reason}:${event.aborted}`);
    });
    pi.on("session_shutdown", (event) => {
      probeEvents.push(`shutdown:${instance}:${event.reason}`);
    });
  };

  const extension = createCortexExtension({
    engine,
    principal,
    now: () => NOW,
    logger: (message) => {
      logs.push(message);
    },
    cryptoShred: true,
    failClosedOnCheckpoint: true,
  });
  const driver = new PiLifecycleDriver({
    factories: [probeFactory, extension],
    engine,
    scopeId: DEFAULT_PRIVATE_SCOPE_ID,
    initialSessionFile: options.initialSessionFile ?? "session-a.jsonl",
    ...(options.onCheckpoint ? { onCheckpoint: options.onCheckpoint } : {}),
  });

  return { engine, principal, driver, probeEvents, logs };
}

async function expectDriverError(
  run: () => Promise<unknown>,
  code: string,
): Promise<void> {
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(PiDriverError);
  expect((caught as PiDriverError).code).toBe(code);
}

describe("Pi lifecycle continuity driver", () => {
  test("runs real switch, compaction and checkpoint callbacks in exact event order", async () => {
    const checkpoints: PiCheckpointObservation[] = [];
    const fixture = makeFixture({ onCheckpoint: (checkpoint) => checkpoints.push(checkpoint) });
    const { driver, engine, probeEvents } = fixture;

    await driver.start({ reason: "startup" });
    expect(driver.currentGeneration).toBe(1);
    expect(driver.eventOrder()).toEqual(["session_start"]);

    await driver.runTurn({
      prompt: "Remember deploy freeze moves to Friday",
      answer: "Noted: deploy freeze moves to Friday.",
      turnIndex: 1,
    });
    const first = await driver.compact({
      branchEntries: branchEntries("deploy freeze moves to Friday"),
      reason: "threshold",
    });
    expect(first.cancelled).toBe(false);
    expect(checkpoints).toHaveLength(1);
    expect(first.checkpoint?.evidenceId).toBe(checkpoints[0]?.evidenceId);

    const cp1 = checkpoints[0] as PiCheckpointObservation;
    expect(cp1.evidenceId.startsWith("ev_pi_checkpoint_")).toBe(true);
    expect(cp1.scopeId).toBe(DEFAULT_PRIVATE_SCOPE_ID);
    expect(cp1.reason).toBe("threshold");
    expect(cp1.willRetry).toBe(false);
    expect(cp1.entryCount).toBe(2);
    expect(cp1.revision).toMatch(/^[0-9a-f]{64}$/);
    expect(cp1.signature.length).toBeGreaterThan(0);
    expect(cp1.sessionUri.startsWith("pi:session:")).toBe(true);

    const switched = await driver.switchSession({
      reason: "resume",
      targetSessionFile: "session-b.jsonl",
      targetBranchEntries: [],
    });
    expect(switched).toEqual({
      cancelled: false,
      previousSessionFile: "session-a.jsonl",
      sessionFile: "session-b.jsonl",
    });
    expect(driver.currentGeneration).toBe(2);

    await driver.runTurn({
      prompt: "Resume corrected plan",
      answer: "Corrected plan noted.",
      turnIndex: 1,
    });
    const second = await driver.compact({
      branchEntries: branchEntries("corrected plan"),
      reason: "manual",
    });
    expect(second.cancelled).toBe(false);
    expect(checkpoints).toHaveLength(2);
    const cp2 = checkpoints[1] as PiCheckpointObservation;
    expect(cp2.evidenceId).not.toBe(cp1.evidenceId);
    expect(cp2.sessionId).not.toBe(cp1.sessionId);
    expect(cp2.reason).toBe("manual");

    await driver.shutdown("quit");
    expect(driver.isActive).toBe(false);

    expect(driver.eventOrder()).toEqual([
      "session_start",
      "before_agent_start",
      "turn_end",
      "session_before_compact",
      "checkpoint",
      "session_compact",
      "session_before_switch",
      "session_shutdown",
      "session_start",
      "before_agent_start",
      "turn_end",
      "session_before_compact",
      "checkpoint",
      "session_compact",
      "session_shutdown",
    ]);

    // Probe callbacks follow the replacement runtime: the old instance is gone
    // before the new session's callbacks fire.
    expect(probeEvents).toEqual([
      "start:1:startup",
      "before-compact:1:threshold",
      "compact:1:threshold",
      "before-switch:1:resume",
      "shutdown:1:resume",
      "start:2:resume",
      "before-compact:2:manual",
      "compact:2:manual",
      "shutdown:2:quit",
    ]);
    const startEntries = driver.trace().filter((entry) => entry.event === "session_start");
    expect(startEntries.map((entry) => entry.generation)).toEqual([1, 2]);
    expect(fixture.logs).toEqual([]);
    expect(evidenceOfClass(engine, "pi_session_start")).toHaveLength(2);
    expect(evidenceOfClass(engine, "pi_turn")).toHaveLength(2);
    expect(evidenceOfClass(engine, "pi_compaction_checkpoint")).toHaveLength(2);
    expect(driver.toolNames().sort()).toEqual([
      "cortex_assert",
      "cortex_forget",
      "cortex_graph",
      "cortex_recall",
      "cortex_record",
      "cortex_watch",
    ]);
  });

  test("duplicate delivery is idempotent and changed payload under the same key is rejected", async () => {
    const sink = new FakeContinuitySink();
    const observations: PiCheckpointObservation[] = [];
    const deliveryResults: SinkDeliveryResult[] = [];
    let route: CheckpointDeliveryRoute = {
      turnId: "turn-1",
      issuer: "pi:p54-agent",
      recipient: "hermes:reviewer",
      sequence: 1,
      priorSequence: 0,
      unresolvedSettings: ["release-window"],
    };

    const fixture = makeFixture({
      onCheckpoint: (checkpoint) => {
        observations.push(checkpoint);
        deliveryResults.push(sink.deliver(checkpointDelivery(checkpoint, route)));
      },
    });
    const { driver, engine } = fixture;

    await driver.start();
    await driver.runTurn({ prompt: "Deploy freeze Friday", answer: "Noted Friday." });
    await driver.compact({ branchEntries: branchEntries("freeze Friday") });
    expect(observations).toHaveLength(1);
    expect(deliveryResults).toHaveLength(1);
    const first = deliveryResults[0] as SinkDeliveryResult;
    if (first.status !== "delivered") throw new Error(`expected delivered, got ${first.status}`);
    expect(first.accepted).toBe(true);
    expect(first.effectApplied).toBe(true);
    expect(first.displayed).toBe(true);
    expect(sink.effects).toHaveLength(1);

    // Real Pi compaction retry produces the same durable checkpoint; the sink
    // must return the original ack without a second effect or display.
    await driver.compact({ branchEntries: branchEntries("freeze Friday") });
    expect(evidenceOfClass(engine, "pi_compaction_checkpoint")).toHaveLength(1);
    expect(observations).toHaveLength(2);
    expect(observations[1]?.evidenceId).toBe(observations[0]?.evidenceId);
    expect(observations[1]?.revision).toBe(observations[0]?.revision);
    const duplicate = deliveryResults[1] as SinkDeliveryResult;
    if (duplicate.status !== "duplicate") {
      throw new Error(`expected duplicate, got ${duplicate.status}`);
    }
    expect(duplicate.accepted).toBe(true);
    expect(duplicate.effectApplied).toBe(false);
    expect(duplicate.displayed).toBe(false);
    expect(duplicate.ack.acknowledgmentId).toBe(first.ack.acknowledgmentId);
    expect(duplicate.ack.duplicate).toBe(true);
    expect(duplicate.ack.effectApplied).toBe(false);
    expect(sink.effects).toHaveLength(1);

    // A changed transcript under the same scope/session/turn/issuer is a new
    // checkpoint revision but a changed payload for the old delivery key.
    await driver.compact({ branchEntries: branchEntries("freeze Monday") });
    expect(observations).toHaveLength(3);
    expect(observations[2]?.evidenceId).not.toBe(observations[0]?.evidenceId);
    expect(evidenceOfClass(engine, "pi_compaction_checkpoint")).toHaveLength(2);
    const conflict = deliveryResults[2] as SinkDeliveryResult;
    if (conflict.status !== "conflict") {
      throw new Error(`expected conflict, got ${conflict.status}`);
    }
    expect(conflict.accepted).toBe(false);
    expect(conflict.code).toBe("payload_conflict");
    expect(conflict.effectApplied).toBe(false);
    expect(conflict.ack?.acknowledgmentId).toBe(first.ack.acknowledgmentId);
    expect(conflict.ack?.revision).toBe(observations[0]?.revision);
    expect(sink.effects).toHaveLength(1);
    expect(sink.acknowledgment(first.ack.acknowledgmentId)?.revision).toBe(
      observations[0]?.revision,
    );

    // A new turn key accepts the new revision; a different issuer is also a
    // distinct key, while display stays deduplicated by recipient + revision.
    route = { ...route, turnId: "turn-2", sequence: 2, priorSequence: 1 };
    await driver.compact({ branchEntries: branchEntries("freeze Monday") });
    const nextTurn = deliveryResults[3] as SinkDeliveryResult;
    if (nextTurn.status !== "delivered") {
      throw new Error(`expected delivered on new turn, got ${nextTurn.status}`);
    }
    expect(nextTurn.effectApplied).toBe(true);
    expect(nextTurn.displayed).toBe(true);
    expect(sink.effects).toHaveLength(2);

    route = { ...route, issuer: "pi:second-agent", sequence: 3 };
    await driver.compact({ branchEntries: branchEntries("freeze Monday") });
    const otherIssuer = deliveryResults[4] as SinkDeliveryResult;
    if (otherIssuer.status !== "delivered") {
      throw new Error(`expected delivered for another issuer, got ${otherIssuer.status}`);
    }
    expect(otherIssuer.effectApplied).toBe(true);
    expect(otherIssuer.displayed).toBe(false);
    expect(sink.effects).toHaveLength(3);
    expect(sink.attempts.map((attempt) => attempt.outcome)).toEqual([
      "delivered",
      "duplicate",
      "payload_conflict",
      "delivered",
      "delivered",
    ]);

    const invalid = sink.deliver({
      ...checkpointDelivery(observations[2] as PiCheckpointObservation, {
        ...route,
        turnId: "turn-3",
      }),
      recipient: "",
    });
    expect(invalid.status).toBe("invalid");
    if (invalid.status !== "invalid") throw new Error("expected invalid delivery");
    expect(invalid.code).toBe("invalid_delivery");
    expect(sink.effects).toHaveLength(3);
    expect(sink.attempts[sink.attempts.length - 1]?.outcome).toBe("invalid_delivery");
  });

  test("acknowledgment advances the recipient cursor only after delivery and new revisions stay visible", async () => {
    const sink = new FakeContinuitySink();
    const observations: PiCheckpointObservation[] = [];
    const results: SinkDeliveryResult[] = [];
    let route: CheckpointDeliveryRoute = {
      turnId: "turn-a",
      issuer: "pi:p54-agent",
      recipient: "hermes:reviewer",
      sequence: 1,
      priorSequence: 0,
    };
    const fixture = makeFixture({
      onCheckpoint: (checkpoint) => {
        observations.push(checkpoint);
        results.push(sink.deliver(checkpointDelivery(checkpoint, route)));
      },
    });
    const { driver } = fixture;
    await driver.start();
    await driver.compact({ branchEntries: branchEntries("revised plan A") });

    const first = results[0] as SinkDeliveryResult;
    if (first.status !== "delivered") throw new Error("expected first delivery");
    expect(first.displayed).toBe(true);
    // Delivery alone does not advance the explicit acknowledgment cursor.
    expect(sink.cursor("hermes:reviewer")).toBeNull();

    // Crash/retry before acknowledgment: duplicate delivery returns the ack
    // and still leaves the cursor untouched.
    await driver.compact({ branchEntries: branchEntries("revised plan A") });
    const duplicate = results[1] as SinkDeliveryResult;
    if (duplicate.status !== "duplicate") throw new Error("expected duplicate redelivery");
    expect(duplicate.ack.acknowledgmentId).toBe(first.ack.acknowledgmentId);
    expect(sink.cursor("hermes:reviewer")).toBeNull();

    const ack = sink.acknowledge(first.ack.acknowledgmentId);
    expect(ack.advanced).toBe(true);
    expect(ack.cursor?.revision).toBe(observations[0]?.revision);
    expect(sink.acknowledge(first.ack.acknowledgmentId).advanced).toBe(false);
    expect(sink.acknowledge("ack_missing").reason).toBe("unknown_acknowledgment");

    // A new decision revision under a new turn key is visible after the old
    // one was acknowledged/dismissed, and the cursor moves only on ack.
    route = { ...route, turnId: "turn-b", sequence: 2, priorSequence: 1 };
    await driver.compact({ branchEntries: branchEntries("revised plan B") });
    const newer = results[2] as SinkDeliveryResult;
    if (newer.status !== "delivered") throw new Error("expected new revision delivery");
    expect(newer.displayed).toBe(true);
    expect(newer.ack.acknowledgmentId).not.toBe(first.ack.acknowledgmentId);
    expect(sink.cursor("hermes:reviewer")?.revision).toBe(observations[0]?.revision);
    const ackNext = sink.acknowledge(newer.ack.acknowledgmentId);
    expect(ackNext.advanced).toBe(true);
    expect(sink.cursor("hermes:reviewer")?.revision).toBe(observations[2]?.revision);
  });

  test("negative controls: cancelled switch/compaction, empty checkpoint and lifecycle guards", async () => {
    const checkpoints: PiCheckpointObservation[] = [];
    let cancelSwitch = true;
    let cancelCompact = false;
    const fixture = makeFixture({
      probeCancelSwitch: () => cancelSwitch,
      probeCancelCompact: () => cancelCompact,
      onCheckpoint: (checkpoint) => checkpoints.push(checkpoint),
    });
    const { driver, engine, probeEvents } = fixture;

    await driver.start();
    const cancelledSwitch = await driver.switchSession({
      reason: "resume",
      targetSessionFile: "session-b.jsonl",
    });
    expect(cancelledSwitch.cancelled).toBe(true);
    expect(driver.currentGeneration).toBe(1);
    expect(driver.isActive).toBe(true);
    expect(driver.eventOrder()).toEqual(["session_start", "session_before_switch"]);
    expect(evidenceOfClass(engine, "pi_session_start")).toHaveLength(1);
    expect(probeEvents).toEqual(["start:1:startup", "before-switch:1:resume"]);

    // Empty branch: real extension writes no checkpoint; no phantom callback.
    const empty = await driver.compact({ branchEntries: [], reason: "manual" });
    expect(empty.cancelled).toBe(false);
    expect(empty.checkpoint).toBeUndefined();
    expect(checkpoints).toHaveLength(0);
    expect(driver.eventOrder().slice(-2)).toEqual(["session_before_compact", "session_compact"]);

    // Probe cancellation stops before the real extension's checkpoint callback.
    cancelCompact = true;
    const cancelledCompact = await driver.compact({
      branchEntries: branchEntries("cancelled compaction"),
      reason: "overflow",
    });
    expect(cancelledCompact.cancelled).toBe(true);
    expect(cancelledCompact.checkpoint).toBeUndefined();
    expect(checkpoints).toHaveLength(0);
    expect(driver.eventOrder().slice(-2)).toEqual([
      "session_before_compact",
      "session_compact_failed",
    ]);
    expect(probeEvents.slice(-2)).toEqual([
      "before-compact:1:overflow",
      "compact-failed:1:overflow:true",
    ]);

    cancelCompact = false;
    cancelSwitch = false;
    const switched = await driver.switchSession({
      reason: "resume",
      targetSessionFile: "session-b.jsonl",
    });
    expect(switched.cancelled).toBe(false);
    expect(driver.currentGeneration).toBe(2);
    expect(probeEvents.slice(-3)).toEqual([
      "before-switch:1:resume",
      "shutdown:1:resume",
      "start:2:resume",
    ]);

    // Fresh driver: lifecycle operations are bounded by start/shutdown state.
    const freshEngine = new CortexEngine({ dbPath: ":memory:", now: () => NOW });
    openEngines.push(freshEngine);
    const freshDriver = new PiLifecycleDriver({
      factories: [
        createCortexExtension({
          engine: freshEngine,
          principal: generateKeypair("pi:p54-fresh", "agent"),
          now: () => NOW,
          logger: () => {},
        }),
      ],
      engine: freshEngine,
    });
    await expectDriverError(
      () => freshDriver.compact({ branchEntries: branchEntries("before start") }),
      "pi_driver_not_started",
    );
    await freshDriver.start();
    await expectDriverError(() => freshDriver.start(), "pi_driver_already_started");
    await freshDriver.shutdown("quit");
    await expectDriverError(
      () => freshDriver.compact({ branchEntries: branchEntries("after shutdown") }),
      "pi_driver_stopped",
    );
    await expectDriverError(
      () => freshDriver.switchSession({ reason: "new" }),
      "pi_driver_stopped",
    );
  });
});

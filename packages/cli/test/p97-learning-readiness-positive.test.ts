import { tmpdir } from "node:os";
import { describe, expect, test } from "bun:test";

import { computeLearningReadiness } from "../src/p97-learning-readiness";

const NOW = 1_800_000_000_000;
const healthy = {
  nowMs: NOW,
  lastSuccessfulDrainMs: NOW - 2_000,
  terminalFailures: 0,
  dirtySections: 0,
  nextRetryAtMs: null as number | null,
};

describe("p97 learning readiness", () => {
  test("healthy drain after pause is ready", () => {
    const ages = [0, 1_500, 8_000];
    const r = computeLearningReadiness({ ...healthy, queuedAgesMs: ages, dirtySections: 3 });
    expect(r.schema).toBe("cortex/p97-learning-readiness@1");
    expect(r).toMatchObject({
      ready: true, state: "ready", oldestQueuedAgeMs: 8_000,
      lastSuccessfulDrainMs: NOW - 2_000, terminalFailures: 0,
      dirtySections: 3, nextRetryAtMs: null, reasons: [],
    });
    expect(ages).toEqual([0, 1_500, 8_000]);
    expect(JSON.stringify(r)).not.toContain(tmpdir());
  });

  test("stalled backlog degrades with content-free reason", () => {
    const r = computeLearningReadiness({
      ...healthy, queuedAgesMs: [1_000, 45_000],
      dirtySections: 2, nextRetryAtMs: NOW + 5_000,
    });
    expect(r).toMatchObject({
      ready: false, state: "degraded", oldestQueuedAgeMs: 45_000,
      nextRetryAtMs: NOW + 5_000,
    });
    expect(r.reasons.length).toBeGreaterThan(0);
    for (const reason of r.reasons) {
      expect(reason.length).toBeGreaterThan(0);
      expect(reason).not.toContain(tmpdir());
    }
  });

  test("threshold is strict and overridable", () => {
    expect(computeLearningReadiness({ ...healthy, queuedAgesMs: [30_000] }))
      .toMatchObject({ ready: true, state: "ready" });
    expect(computeLearningReadiness({ ...healthy, queuedAgesMs: [5_001], staleThresholdMs: 5_000 }))
      .toMatchObject({ ready: false, state: "degraded", oldestQueuedAgeMs: 5_001 });
  });

  test("stalled failures degrade, nulls stay null, recovery clears", () => {
    expect(computeLearningReadiness({
      ...healthy, queuedAgesMs: [], lastSuccessfulDrainMs: null, terminalFailures: 2,
    })).toMatchObject({
      ready: false, state: "degraded", lastSuccessfulDrainMs: null,
      oldestQueuedAgeMs: null, terminalFailures: 2, nextRetryAtMs: null,
    });
    expect(computeLearningReadiness({
      ...healthy, queuedAgesMs: [], lastSuccessfulDrainMs: NOW, terminalFailures: 0,
    })).toMatchObject({ ready: true, state: "ready", oldestQueuedAgeMs: null, reasons: [] });
  });
});

import { describe, expect, test } from "bun:test";

import { observeJobRecovery } from "../src/p99-jobs.ts";

describe("p99 jobs positive control", () => {
  test("an open promoted learning job drains once across close and reopen", async () => {
    const observation = await observeJobRecovery(false);
    expect(observation).toEqual({
      status: "done",
      processed: 1,
      ready: true,
      effects: 1,
    });
  }, 30_000);
});

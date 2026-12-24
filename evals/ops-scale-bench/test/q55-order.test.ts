/**
 * Wave 55 §7 — hermetic tests for the deterministic paired-query schedule
 * (`cortex/q55-order@1`).
 *
 * Positive controls cover deterministic rebuilds, identical arm membership,
 * warm/cold/easy/hard stratification, arm and member order counterbalancing,
 * five warm-ups per warm arm and cache isolation through the execution seam.
 * Discriminating negative controls tamper membership, order, cache namespaces
 * and modes, and verify malformed inputs fail loudly.
 */

import { describe, expect, test } from "bun:test";

import {
  DEFAULT_ORDER_ARMS,
  DEFAULT_ORDER_SEED,
  DEFAULT_WARMUP_RUNS,
  MIN_PAIRED_WARM_QUERIES_PER_ARM,
  Q55_ORDER_SCHEMA,
  buildPairedQuerySchedule,
  counterbalancedArmOrder,
  counterbalancedMemberOrder,
  runPairedQuerySchedule,
  validatePairedQuerySchedule,
  type PairedQuerySchedule,
  type ScheduleQuery,
  type ScheduledQueryRun,
} from "../src/q55-order.ts";

function sampleQueries(): ScheduleQuery[] {
  return [
    {
      id: "pair-01-a",
      pairId: "pair-01",
      temperature: "warm",
      difficulty: "easy",
      subject: "workshop-a",
    },
    {
      id: "pair-01-b",
      pairId: "pair-01",
      temperature: "warm",
      difficulty: "easy",
      subject: "workshop-b",
    },
    {
      id: "pair-02-a",
      pairId: "pair-02",
      temperature: "warm",
      difficulty: "hard",
      subject: "kiln-a",
    },
    {
      id: "pair-02-b",
      pairId: "pair-02",
      temperature: "warm",
      difficulty: "hard",
      subject: "kiln-b",
    },
    {
      id: "pair-03-a",
      pairId: "pair-03",
      temperature: "cold",
      difficulty: "easy",
      subject: "annex-a",
    },
    {
      id: "pair-03-b",
      pairId: "pair-03",
      temperature: "cold",
      difficulty: "easy",
      subject: "annex-b",
    },
    {
      id: "pair-04-a",
      pairId: "pair-04",
      temperature: "cold",
      difficulty: "hard",
      subject: "press-a",
    },
    {
      id: "pair-04-b",
      pairId: "pair-04",
      temperature: "cold",
      difficulty: "hard",
      subject: "press-b",
    },
  ];
}

/** Eight two-member pairs spanning warm/cold and easy/hard strata. */
function balancedQueries(pairCount = 8): ScheduleQuery[] {
  const queries: ScheduleQuery[] = [];
  for (let index = 0; index < pairCount; index += 1) {
    const suffix = String(index + 1).padStart(2, "0");
    const temperature = index % 3 === 0 ? "cold" : "warm";
    const difficulty = index % 2 === 0 ? "easy" : "hard";
    for (const member of ["a", "b"] as const) {
      queries.push({
        id: `pair-${suffix}-${member}`,
        pairId: `pair-${suffix}`,
        temperature,
        difficulty,
      });
    }
  }
  return queries;
}

function cloneSchedule(schedule: PairedQuerySchedule): PairedQuerySchedule {
  return JSON.parse(JSON.stringify(schedule)) as PairedQuerySchedule;
}

function measuredByArm(
  schedule: PairedQuerySchedule,
  arm: string,
): ScheduledQueryRun[] {
  return schedule.runs.filter(
    (run) => run.phase === "measure" && run.arm === arm,
  );
}

function warmupByArm(
  schedule: PairedQuerySchedule,
  arm: string,
): ScheduledQueryRun[] {
  return schedule.runs.filter(
    (run) => run.phase === "warmup" && run.arm === arm,
  );
}

function blockArmOrder(
  schedule: PairedQuerySchedule,
  blockIndex: number,
): string[] {
  const runs = schedule.runs.filter(
    (run) => run.phase === "measure" && run.blockIndex === blockIndex,
  );
  const firstByArm = new Map<string, number>();
  for (const run of runs) {
    if (!firstByArm.has(run.arm)) firstByArm.set(run.arm, run.armPosition);
  }
  return [...firstByArm.entries()]
    .sort((left, right) => left[1] - right[1])
    .map(([arm]) => arm);
}

describe("q55-order — deterministic schedule", () => {
  test("rebuilds identically, ignores input array order and is JSON-serializable", () => {
    expect(Q55_ORDER_SCHEMA).toBe("cortex/q55-order@1");
    expect(DEFAULT_ORDER_SEED).toBe(42);
    expect(DEFAULT_WARMUP_RUNS).toBe(5);
    expect(MIN_PAIRED_WARM_QUERIES_PER_ARM).toBe(200);
    expect([...DEFAULT_ORDER_ARMS]).toEqual(["baseline", "candidate"]);

    const queries = sampleQueries();
    const first = buildPairedQuerySchedule(queries, {
      arms: ["baseline", "candidate"],
      seed: 42,
    });
    const second = buildPairedQuerySchedule(queries, {
      arms: ["baseline", "candidate"],
      seed: 42,
    });
    const reversedInput = buildPairedQuerySchedule(
      [...queries].reverse(),
      { arms: ["baseline", "candidate"], seed: 42 },
    );
    const shuffledInput = buildPairedQuerySchedule(
      [queries[5]!, queries[0]!, queries[7]!, queries[2]!, queries[4]!, queries[1]!, queries[6]!, queries[3]!],
      { arms: ["baseline", "candidate"], seed: 42 },
    );

    expect(second).toEqual(first);
    expect(reversedInput).toEqual(first);
    expect(shuffledInput).toEqual(first);
    expect(first.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.parse(JSON.stringify(first))).toEqual(first);
    expect(validatePairedQuerySchedule(first)).toEqual({ ok: true, errors: [] });

    const otherSeed = buildPairedQuerySchedule(queries, {
      arms: ["baseline", "candidate"],
      seed: 43,
    });
    expect(otherSeed.fingerprint).not.toBe(first.fingerprint);
    const firstPairOrder = first.runs
      .filter((run) => run.phase === "measure" && run.replicate === 0)
      .map((run) => run.pairId)
      .filter((pairId, index, all) => all.indexOf(pairId) === index);
    const otherPairOrder = otherSeed.runs
      .filter((run) => run.phase === "measure" && run.replicate === 0)
      .map((run) => run.pairId)
      .filter((pairId, index, all) => all.indexOf(pairId) === index);
    expect(firstPairOrder).toHaveLength(4);
    expect(otherPairOrder).toHaveLength(4);
    expect(otherPairOrder).not.toEqual(firstPairOrder);
  });
});

describe("q55-order — identical membership and stratification", () => {
  test("every arm measures the same queries in every stratum, with five warm-ups per arm", () => {
    const queries = sampleQueries();
    const schedule = buildPairedQuerySchedule(queries);
    expect(validatePairedQuerySchedule(schedule).ok).toBe(true);

    expect(schedule.queryCount).toBe(8);
    expect(schedule.pairCount).toBe(4);
    expect(schedule.replicates).toBe(1);
    expect(schedule.warmupRunsPerArm).toBe(5);
    expect(schedule.stratumCounts).toEqual({
      "warm-easy": 2,
      "warm-hard": 2,
      "cold-easy": 2,
      "cold-hard": 2,
    });

    const allIds = queries.map((query) => query.id).sort();
    const warmIds = queries
      .filter((query) => query.temperature === "warm")
      .map((query) => query.id)
      .sort();
    for (const arm of schedule.arms) {
      const measured = measuredByArm(schedule, arm);
      expect(measured.map((run) => run.queryId).sort()).toEqual(allIds);
      expect(measured).toHaveLength(8);
      const counts: Record<string, number> = {};
      for (const run of measured) {
        counts[run.stratum] = (counts[run.stratum] ?? 0) + 1;
      }
      expect(counts).toEqual({
        "warm-easy": 2,
        "warm-hard": 2,
        "cold-easy": 2,
        "cold-hard": 2,
      });

      const warmups = warmupByArm(schedule, arm);
      expect(warmups).toHaveLength(DEFAULT_WARMUP_RUNS);
      expect(warmups.map((run) => run.queryId).sort()).toEqual(
        Array.from(
          { length: DEFAULT_WARMUP_RUNS },
          (_unused, index) => warmIds[index % warmIds.length]!,
        ).sort(),
      );
      expect(warmups.every((run) => run.temperature === "warm")).toBe(true);
      expect(new Set(warmups.map((run) => run.queryId))).toEqual(
        new Set(warmIds),
      );
    }

    const baselineIds = measuredByArm(schedule, "baseline")
      .map((run) => run.queryId)
      .sort();
    const candidateIds = measuredByArm(schedule, "candidate")
      .map((run) => run.queryId)
      .sort();
    expect(candidateIds).toEqual(baselineIds);

    const replicated = buildPairedQuerySchedule(queries, {
      arms: ["baseline", "candidate"],
      replicates: 2,
    });
    expect(validatePairedQuerySchedule(replicated).ok).toBe(true);
    for (const arm of replicated.arms) {
      const measured = measuredByArm(replicated, arm);
      expect(measured).toHaveLength(16);
      for (const id of allIds) {
        expect(measured.filter((run) => run.queryId === id)).toHaveLength(2);
      }
    }
  });

  test("explicit warm-up queries are honored and default warm-ups cycle warm queries", () => {
    const queries = sampleQueries();
    const explicit = buildPairedQuerySchedule(queries, {
      warmupRuns: 3,
      warmupQueryIds: ["pair-02-b", "pair-02-a"],
    });
    expect(validatePairedQuerySchedule(explicit).ok).toBe(true);
    expect(explicit.warmupRunsPerArm).toBe(3);
    const roundQueries = new Map<number, string>();
    for (const run of explicit.runs.filter((entry) => entry.phase === "warmup")) {
      expect(["pair-02-a", "pair-02-b"]).toContain(run.queryId);
      const prior = roundQueries.get(run.blockIndex);
      if (prior === undefined) roundQueries.set(run.blockIndex, run.queryId);
      else expect(prior).toBe(run.queryId);
    }
    expect(roundQueries.get(0)).toBe("pair-02-b");
    expect(roundQueries.get(1)).toBe("pair-02-a");
    expect(roundQueries.get(2)).toBe("pair-02-b");

    const coldOnly = buildPairedQuerySchedule(
      queries.filter((query) => query.temperature === "cold"),
    );
    expect(coldOnly.warmupRunsPerArm).toBe(0);
    expect(coldOnly.runs.every((run) => run.phase === "measure")).toBe(true);
    expect(validatePairedQuerySchedule(coldOnly).ok).toBe(true);
  });

  test("negative controls: malformed inputs and tampered membership fail loudly", () => {
    const queries = sampleQueries();
    expect(() => buildPairedQuerySchedule([])).toThrow(/at least one query/);
    expect(() =>
      buildPairedQuerySchedule([...queries, { ...queries[0]! }]),
    ).toThrow(/duplicate query id/);
    expect(() =>
      buildPairedQuerySchedule(queries, { arms: ["same", "same"] }),
    ).toThrow(/duplicate arm/);
    expect(() => buildPairedQuerySchedule(queries, { arms: [] })).toThrow(
      /at least one arm/,
    );
    expect(() =>
      buildPairedQuerySchedule([
        { ...queries[0]!, temperature: "lukewarm" as "warm" },
      ]),
    ).toThrow(/invalid temperature/);
    expect(() =>
      buildPairedQuerySchedule([
        { ...queries[0]!, difficulty: "trivial" as "easy" },
      ]),
    ).toThrow(/invalid difficulty/);
    expect(() =>
      buildPairedQuerySchedule(queries, { warmupQueryIds: ["pair-03-a"] }),
    ).toThrow(/warmup query "pair-03-a" must have temperature "warm"/);
    expect(() =>
      buildPairedQuerySchedule(queries, { warmupQueryIds: ["missing-id"] }),
    ).toThrow(/not in the query set/);
    expect(() =>
      buildPairedQuerySchedule(queries, { warmupRuns: -1 }),
    ).toThrow(/warmupRuns/);
    expect(() =>
      buildPairedQuerySchedule(queries, { replicates: 0 }),
    ).toThrow(/replicates/);

    const schedule = buildPairedQuerySchedule(queries);
    const tampered = cloneSchedule(schedule);
    const candidateMeasure = tampered.runs.find(
      (run) => run.phase === "measure" && run.arm === "candidate",
    );
    expect(candidateMeasure).toBeDefined();
    if (candidateMeasure) candidateMeasure.queryId = "pair-01-a";
    const validation = validatePairedQuerySchedule(tampered);
    expect(validation.ok).toBe(false);
    expect(
      validation.errors.some((error) => error.includes("membership")),
    ).toBe(true);

    const emptyRuns = cloneSchedule(schedule);
    emptyRuns.runs = [];
    expect(validatePairedQuerySchedule(emptyRuns).ok).toBe(false);

    const wrongSchema = cloneSchedule(schedule);
    (wrongSchema as { schema: string }).schema = "cortex/other@1";
    expect(
      validatePairedQuerySchedule(wrongSchema).errors.some((error) =>
        error.includes("schema"),
      ),
    ).toBe(true);
  });
});

describe("q55-order — order counterbalancing", () => {
  test("arm order rotates/reverses across blocks and balances every position", () => {
    const twoArms = ["baseline", "candidate"] as const;
    expect(counterbalancedArmOrder(twoArms, 0)).toEqual(["baseline", "candidate"]);
    expect(counterbalancedArmOrder(twoArms, 1)).toEqual(["candidate", "baseline"]);
    expect(counterbalancedArmOrder(twoArms, 2)).toEqual(["candidate", "baseline"]);
    expect(counterbalancedArmOrder(twoArms, 3)).toEqual(["baseline", "candidate"]);
    expect(counterbalancedArmOrder(twoArms, 4)).toEqual(["baseline", "candidate"]);
    for (let block = 0; block < 12; block += 1) {
      const forward = counterbalancedArmOrder(twoArms, block);
      const opposite = counterbalancedArmOrder(twoArms, block + 2);
      expect(opposite).toEqual([...forward].reverse());
    }

    const threeArms = ["A", "B", "C"] as const;
    const permutations = Array.from({ length: 6 }, (_unused, block) =>
      counterbalancedArmOrder(threeArms, block).join(""),
    );
    expect(new Set(permutations).size).toBe(6);
    for (const arm of threeArms) {
      expect(permutations.filter((order) => order[0] === arm)).toHaveLength(2);
    }

    const fourArms = ["A", "B", "C", "D"] as const;
    for (const arm of fourArms) {
      const positions = [0, 1, 2, 3].map((position) =>
        Array.from({ length: 8 }, (_unused, block) =>
          counterbalancedArmOrder(fourArms, block)[position] === arm ? 1 : 0,
        ).reduce<number>((sum, value) => sum + value, 0),
      );
      expect(positions).toEqual([2, 2, 2, 2]);
    }

    expect(counterbalancedMemberOrder(["a", "b", "c"], 0)).toEqual(["a", "b", "c"]);
    expect(counterbalancedMemberOrder(["a", "b", "c"], 1)).toEqual(["b", "c", "a"]);
    expect(counterbalancedMemberOrder(["a", "b", "c"], 2)).toEqual(["c", "a", "b"]);
    expect(counterbalancedMemberOrder(["a", "b", "c"], 3)).toEqual(["a", "b", "c"]);
  });

  test("schedule balances first arm and arm positions; member order rotates per arm", () => {
    const schedule = buildPairedQuerySchedule(balancedQueries(8), {
      arms: ["baseline", "candidate"],
      warmupRuns: 0,
    });
    expect(validatePairedQuerySchedule(schedule).ok).toBe(true);
    expect(schedule.pairCount).toBe(8);

    const firstPosition = { baseline: 0, candidate: 0 };
    const positionCounts: Record<string, { baseline: number; candidate: number }> = {
      "0": { baseline: 0, candidate: 0 },
      "1": { baseline: 0, candidate: 0 },
    };
    const directions: Record<string, number> = { "baseline>candidate": 0, "candidate>baseline": 0 };
    for (let block = 0; block < 8; block += 1) {
      const order = blockArmOrder(schedule, block);
      expect(order).toEqual(
        counterbalancedArmOrder(schedule.arms, block),
      );
      firstPosition[order[0] as "baseline" | "candidate"] += 1;
      order.forEach((arm, position) => {
        positionCounts[String(position)]![arm as "baseline" | "candidate"] += 1;
      });
      const direction = `${order[0]}>${order[1]}`;
      directions[direction] = (directions[direction] ?? 0) + 1;
    }
    expect(firstPosition).toEqual({ baseline: 4, candidate: 4 });
    expect(positionCounts).toEqual({
      "0": { baseline: 4, candidate: 4 },
      "1": { baseline: 4, candidate: 4 },
    });
    expect(directions).toEqual({
      "baseline>candidate": 4,
      "candidate>baseline": 4,
    });

    // For a two-member pair, each arm leads with each member position equally
    // often (the suffix "-a" or "-b" identifies the first/second member).
    const firstMemberByArm = new Map<string, Map<string, number>>();
    for (let block = 0; block < 8; block += 1) {
      const blockRuns = schedule.runs.filter(
        (run) => run.phase === "measure" && run.blockIndex === block,
      );
      for (const arm of schedule.arms) {
        const armRuns = blockRuns
          .filter((run) => run.arm === arm)
          .sort((left, right) => left.runIndex - right.runIndex);
        const first = armRuns[0]?.queryId;
        expect(first).toBeDefined();
        const memberPosition = first!.endsWith("-a") ? "a" : "b";
        const counts = firstMemberByArm.get(arm) ?? new Map<string, number>();
        counts.set(memberPosition, (counts.get(memberPosition) ?? 0) + 1);
        firstMemberByArm.set(arm, counts);
        // The position rotation puts the two arms in opposite member order.
        const sorted = armRuns.map((run) => run.queryId).sort();
        const expected = counterbalancedMemberOrder(
          sorted,
          armRuns[0]!.armPosition,
        );
        expect(armRuns.map((run) => run.queryId)).toEqual(expected);
      }
      const baselineOrder = blockRuns
        .filter((run) => run.arm === "baseline")
        .sort((left, right) => left.runIndex - right.runIndex)
        .map((run) => run.queryId);
      const candidateOrder = blockRuns
        .filter((run) => run.arm === "candidate")
        .sort((left, right) => left.runIndex - right.runIndex)
        .map((run) => run.queryId);
      expect(candidateOrder).not.toEqual(baselineOrder);
    }
    for (const arm of schedule.arms) {
      expect(firstMemberByArm.get(arm)?.get("a")).toBe(4);
      expect(firstMemberByArm.get(arm)?.get("b")).toBe(4);
    }
  });

  test("negative controls: tampered arm order and member order fail validation", () => {
    const schedule = buildPairedQuerySchedule(balancedQueries(4), {
      arms: ["baseline", "candidate"],
      warmupRuns: 0,
    });
    expect(validatePairedQuerySchedule(schedule).ok).toBe(true);

    const badArmOrder = cloneSchedule(schedule);
    const blockZero = badArmOrder.runs.filter(
      (run) => run.phase === "measure" && run.blockIndex === 0,
    );
    const baselineRun = blockZero.find((run) => run.arm === "baseline");
    const candidateRun = blockZero.find((run) => run.arm === "candidate");
    expect(baselineRun).toBeDefined();
    expect(candidateRun).toBeDefined();
    if (baselineRun && candidateRun) {
      [baselineRun.armPosition, candidateRun.armPosition] = [
        candidateRun.armPosition,
        baselineRun.armPosition,
      ];
    }
    const armValidation = validatePairedQuerySchedule(badArmOrder);
    expect(armValidation.ok).toBe(false);
    expect(
      armValidation.errors.some((error) => error.includes("counterbalanced")),
    ).toBe(true);

    const badMemberOrder = cloneSchedule(schedule);
    const baselineBlock = badMemberOrder.runs
      .filter((run) => run.phase === "measure" && run.blockIndex === 0 && run.arm === "baseline")
      .sort((left, right) => left.runIndex - right.runIndex);
    expect(baselineBlock).toHaveLength(2);
    [baselineBlock[0]!.queryId, baselineBlock[1]!.queryId] = [
      baselineBlock[1]!.queryId,
      baselineBlock[0]!.queryId,
    ];
    const orderValidation = validatePairedQuerySchedule(badMemberOrder);
    expect(orderValidation.ok).toBe(false);
    expect(
      orderValidation.errors.some((error) => error.includes("query order")),
    ).toBe(true);
  });
});

describe("q55-order — cache isolation across arms", () => {
  test("warm namespaces are per arm, cold namespaces are per run, and none cross arms", () => {
    const queries = sampleQueries();
    const schedule = buildPairedQuerySchedule(queries, {
      arms: ["baseline", "candidate"],
      replicates: 2,
      warmupRuns: 2,
    });
    expect(validatePairedQuerySchedule(schedule).ok).toBe(true);

    const warmNamespaces = new Map<string, Set<string>>();
    const coldNamespaces: string[] = [];
    for (const run of schedule.runs) {
      if (run.temperature === "warm") {
        expect(run.cacheMode).toBe("reuse");
        const set = warmNamespaces.get(run.arm) ?? new Set<string>();
        set.add(run.cacheNamespace);
        warmNamespaces.set(run.arm, set);
      } else {
        expect(run.cacheMode).toBe("reset");
        coldNamespaces.push(run.cacheNamespace);
      }
    }
    expect([...warmNamespaces.get("baseline")!]).toHaveLength(1);
    expect([...warmNamespaces.get("candidate")!]).toHaveLength(1);
    const baselineWarm = [...warmNamespaces.get("baseline")!][0]!;
    const candidateWarm = [...warmNamespaces.get("candidate")!][0]!;
    expect(baselineWarm).not.toBe(candidateWarm);
    expect(coldNamespaces).toHaveLength(16); // 4 cold queries x 2 arms x 2 replicates
    expect(new Set(coldNamespaces).size).toBe(coldNamespaces.length);
    expect(coldNamespaces).not.toContain(baselineWarm);
    expect(coldNamespaces).not.toContain(candidateWarm);

    // Warm-ups and measured warm runs share the arm's namespace.
    for (const arm of schedule.arms) {
      const warmNames = new Set(
        schedule.runs
          .filter((run) => run.arm === arm && run.temperature === "warm")
          .map((run) => run.cacheNamespace),
      );
      expect(warmNames.size).toBe(1);
    }
  });

  test("execution seam gives each arm and cold run an isolated cache map", async () => {
    const queries = sampleQueries();
    const schedule = buildPairedQuerySchedule(queries, {
      arms: ["baseline", "candidate"],
      replicates: 2,
      warmupRuns: 2,
    });
    expect(validatePairedQuerySchedule(schedule).ok).toBe(true);

    const events: Array<{
      arm: string;
      phase: "warmup" | "measure";
      temperature: "warm" | "cold";
      cacheSizeAtStart: number;
      visitsForArm: number;
    }> = [];
    const warmCacheRefs = new Map<string, Set<Map<string, unknown>>>();
    const coldCacheRefs = new Set<Map<string, unknown>>();
    let asyncTicks = 0;

    const result = await runPairedQuerySchedule(schedule, queries, async ({ run, query, cache }) => {
      await Promise.resolve();
      asyncTicks += 1;
      expect(query.id).toBe(run.queryId);
      const cacheSizeAtStart = cache.size;
      if (run.phase === "warmup" || run.temperature === "warm") {
        const refs = warmCacheRefs.get(run.arm) ?? new Set<Map<string, unknown>>();
        refs.add(cache);
        warmCacheRefs.set(run.arm, refs);
      } else {
        coldCacheRefs.add(cache);
      }

      // No arm marker from another arm may ever be visible.
      for (const arm of schedule.arms) {
        if (arm !== run.arm) {
          expect(cache.has(`arm-marker:${arm}`)).toBe(false);
        }
      }
      if (run.temperature === "cold") {
        expect(cache.size).toBe(0);
      }
      if (run.phase === "warmup" && cache.has("arm-marker")) {
        expect(cache.get("arm-marker")).toBe(run.arm);
      }
      const visitsKey = "warmup-visits";
      const visitsBefore = Number(cache.get(visitsKey) ?? 0);
      if (run.phase === "measure" && run.temperature === "warm") {
        // Warm measured runs observe state written by that arm's warm-ups.
        expect(visitsBefore).toBeGreaterThan(0);
      }
      if (run.temperature === "warm") {
        cache.set("arm-marker", run.arm);
        cache.set(visitsKey, visitsBefore + 1);
        cache.set(`query:${query.id}`, true);
      } else {
        cache.set("cold-marker", run.runId);
        cache.set("arm-marker", run.arm);
      }
      events.push({
        arm: run.arm,
        phase: run.phase,
        temperature: run.temperature,
        cacheSizeAtStart,
        visitsForArm: visitsBefore,
      });
      return { arm: run.arm, runId: run.runId };
    });

    expect(asyncTicks).toBe(schedule.runs.length);
    expect(result.results).toHaveLength(schedule.runs.length);
    expect(result.results.map((entry) => entry.runId)).toEqual(
      schedule.runs.map((run) => run.runId),
    );
    expect(result.results.map((entry) => entry.value.runId)).toEqual(
      schedule.runs.map((run) => run.runId),
    );
    expect(events).toHaveLength(schedule.runs.length);

    // Each arm shares one warm cache map across warm-ups and measured warm
    // runs; the two arms never share warm maps; cold maps are always distinct.
    for (const arm of schedule.arms) {
      expect(warmCacheRefs.get(arm)?.size).toBe(1);
    }
    const baselineWarmMap = [...warmCacheRefs.get("baseline")!][0]!;
    const candidateWarmMap = [...warmCacheRefs.get("candidate")!][0]!;
    expect(baselineWarmMap).not.toBe(candidateWarmMap);
    expect(baselineWarmMap.has("arm-marker:candidate")).toBe(false);
    expect(candidateWarmMap.has("arm-marker:baseline")).toBe(false);
    const expectedColdRuns = schedule.runs.filter(
      (run) => run.temperature === "cold",
    ).length;
    expect(coldCacheRefs.size).toBe(expectedColdRuns);
    for (const coldCache of coldCacheRefs) {
      expect(coldCache).not.toBe(baselineWarmMap);
      expect(coldCache).not.toBe(candidateWarmMap);
    }

    // Warm measured runs after cold runs still see the arm's warm cache.
    const baselineWarmMapSizeAtEnd = baselineWarmMap.size;
    expect(baselineWarmMapSizeAtEnd).toBeGreaterThan(0);
    expect(baselineWarmMap.get("arm-marker")).toBe("baseline");
  });

  test("negative controls: tampered cache mode, shared namespace and reused cold namespace fail", async () => {
    const schedule = buildPairedQuerySchedule(sampleQueries(), {
      arms: ["baseline", "candidate"],
      replicates: 1,
      warmupRuns: 2,
    });

    const wrongMode = cloneSchedule(schedule);
    const coldRun = wrongMode.runs.find((run) => run.temperature === "cold");
    expect(coldRun).toBeDefined();
    if (coldRun) coldRun.cacheMode = "reuse";
    expect(
      validatePairedQuerySchedule(wrongMode).errors.some((error) =>
        error.includes('cacheMode "reset"'),
      ),
    ).toBe(true);

    const sharedAcrossArms = cloneSchedule(schedule);
    const baselineWarm = sharedAcrossArms.runs.find(
      (run) => run.temperature === "warm" && run.arm === "baseline",
    )!;
    const candidateWarmRuns = sharedAcrossArms.runs.filter(
      (run) => run.temperature === "warm" && run.arm === "candidate",
    );
    for (const run of candidateWarmRuns) {
      run.cacheNamespace = baselineWarm.cacheNamespace;
    }
    const sharedValidation = validatePairedQuerySchedule(sharedAcrossArms);
    expect(sharedValidation.ok).toBe(false);
    expect(
      sharedValidation.errors.some((error) =>
        error.includes("shared across arms") || error.includes("unique across arms"),
      ),
    ).toBe(true);
    await expect(
      runPairedQuerySchedule(sharedAcrossArms, sampleQueries(), () => undefined),
    ).rejects.toThrow(/invalid schedule/);

    const reusedCold = cloneSchedule(schedule);
    const coldRuns = reusedCold.runs.filter((run) => run.temperature === "cold");
    expect(coldRuns.length).toBeGreaterThan(1);
    coldRuns[1]!.cacheNamespace = coldRuns[0]!.cacheNamespace;
    expect(
      validatePairedQuerySchedule(reusedCold).errors.some((error) =>
        error.includes("reused"),
      ),
    ).toBe(true);

    const coldWarmCollision = cloneSchedule(schedule);
    const warmRun = coldWarmCollision.runs.find(
      (run) => run.temperature === "warm",
    )!;
    const coldCollision = coldWarmCollision.runs.find(
      (run) => run.temperature === "cold",
    )!;
    coldCollision.cacheNamespace = warmRun.cacheNamespace;
    const collisionValidation = validatePairedQuerySchedule(coldWarmCollision);
    expect(collisionValidation.ok).toBe(false);
    expect(
      collisionValidation.errors.some((error) => error.includes("collides")),
    ).toBe(true);
  });

  test("execution seam rejects missing or mismatched query supplies", async () => {
    const queries = sampleQueries();
    const schedule = buildPairedQuerySchedule(queries);
    await expect(
      runPairedQuerySchedule(schedule, queries.slice(0, 2), () => undefined),
    ).rejects.toThrow(/not supplied/);
    const mismatched = queries.map((query) =>
      query.id === "pair-01-a" ? { ...query, difficulty: "hard" as const } : query,
    );
    await expect(
      runPairedQuerySchedule(schedule, mismatched, () => undefined),
    ).rejects.toThrow(/differs from the schedule/);
  });
});

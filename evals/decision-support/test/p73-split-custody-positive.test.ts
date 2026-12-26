import { describe, expect, test } from "bun:test";

import {
  P73_SPLIT_CUSTODY_SCHEMA,
  auditSplitCustody,
  buildSealedCommitment,
  type CustodySplitName,
  type CustodyTaskDescriptor,
} from "../src/p73-split-custody.ts";

const SPLITS: readonly CustodySplitName[] = [
  "development",
  "calibration",
  "variance_pilot",
  "confirmation",
] as const;

const FAMILIES = ["billing_reconciliation", "policy_exception"] as const;

// One clean task per cluster in the main fixture; eight clusters per family
// per split stays comfortably above the required six clusters per family.
const CLUSTERS_PER_FAMILY_PER_SPLIT = 8;
const EXPECTED_SPLIT_TASKS =
  FAMILIES.length * CLUSTERS_PER_FAMILY_PER_SPLIT;

function makeRng(seed: number): () => number {
  let state = (seed >>> 0) || 0x9e3779b9;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0x1_0000_0000;
  };
}

function opaqueWord(rng: () => number): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz";
  let word = "";
  for (let index = 0; index < 8; index += 1) {
    word += alphabet.charAt(Math.floor(rng() * alphabet.length));
  }
  return word;
}

function uniqueText(rng: () => number, wordCount: number): string {
  const words: string[] = [];
  for (let index = 0; index < wordCount; index += 1) {
    words.push(opaqueWord(rng));
  }
  return `${words.join(" ")}.`;
}

function uniqueId(prefix: string, index: number): string {
  return `${prefix}${index.toString(36).padStart(5, "0")}`;
}

interface TaskSeed {
  taskIndex: number;
  family: string;
  split: CustodySplitName;
  clusterId: string;
  templateId: string;
  repositoryId: string;
  documentCount: number;
}

function buildTask(seed: TaskSeed): CustodyTaskDescriptor {
  const rng = makeRng(
    (0x51ed270b ^ Math.imul(seed.taskIndex + 1, 2654435761)) >>> 0,
  );
  const documents = Array.from(
    { length: seed.documentCount },
    (_, documentIndex) => ({
      id: uniqueId("dc", seed.taskIndex * 4 + documentIndex),
      text: uniqueText(rng, 10),
      metadata: { page: documentIndex + 1 },
    }),
  );
  return {
    opaqueId: uniqueId("op", seed.taskIndex),
    family: seed.family,
    clusterId: seed.clusterId,
    templateId: seed.templateId,
    repositoryId: seed.repositoryId,
    split: seed.split,
    promptText: uniqueText(rng, 10),
    documents,
  };
}

function buildCleanCustodyFixture(): CustodyTaskDescriptor[] {
  const tasks: CustodyTaskDescriptor[] = [];
  let taskIndex = 0;
  let templateIndex = 0;
  let repositoryIndex = 0;
  for (const split of SPLITS) {
    for (const family of FAMILIES) {
      for (
        let clusterIndex = 0;
        clusterIndex < CLUSTERS_PER_FAMILY_PER_SPLIT;
        clusterIndex += 1
      ) {
        tasks.push(
          buildTask({
            taskIndex,
            family,
            split,
            clusterId: uniqueId("cl", taskIndex),
            templateId: uniqueId("tp", templateIndex),
            repositoryId: uniqueId("rp", repositoryIndex),
            documentCount: (taskIndex % 2) + 1,
          }),
        );
        taskIndex += 1;
        templateIndex += 1;
        repositoryIndex += 1;
      }
    }
  }
  return tasks;
}

function buildMultiTaskClusterFixture(): CustodyTaskDescriptor[] {
  const tasks: CustodyTaskDescriptor[] = [];
  let taskIndex = 0;
  let templateIndex = 0;
  let repositoryIndex = 0;
  for (const split of SPLITS) {
    for (const family of FAMILIES) {
      const tasksPerCluster = family === FAMILIES[0] ? 2 : 1;
      for (
        let clusterIndex = 0;
        clusterIndex < CLUSTERS_PER_FAMILY_PER_SPLIT;
        clusterIndex += 1
      ) {
        const clusterId = uniqueId("cm", taskIndex);
        for (let within = 0; within < tasksPerCluster; within += 1) {
          tasks.push(
            buildTask({
              taskIndex,
              family,
              split,
              clusterId,
              templateId: uniqueId("tp", templateIndex),
              repositoryId: uniqueId("rp", repositoryIndex),
              documentCount: 1,
            }),
          );
          taskIndex += 1;
          templateIndex += 1;
          repositoryIndex += 1;
        }
      }
    }
  }
  return tasks;
}

function deterministicShuffle<T>(
  items: readonly T[],
  seed: number,
): T[] {
  const shuffled = [...items];
  const rng = makeRng(seed);
  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(rng() * (index + 1));
    const current = shuffled[index]!;
    shuffled[index] = shuffled[swapIndex]!;
    shuffled[swapIndex] = current;
  }
  return shuffled;
}

describe("p73-split-custody positive control", () => {
  test("accepts fully disjoint four-split custody and reports exact counts", () => {
    const tasks = buildCleanCustodyFixture();
    expect(tasks).toHaveLength(SPLITS.length * EXPECTED_SPLIT_TASKS);

    // Prove the input itself is clean: every cluster, template, repository
    // and prompt/document text occurs exactly once across all splits.
    for (const field of ["clusterId", "templateId", "repositoryId"] as const) {
      const values = tasks.map((task) => task[field]);
      expect(new Set(values).size).toBe(values.length);
    }
    const texts = tasks.flatMap((task) => [
      task.promptText,
      ...task.documents.map((document) => document.text),
    ]);
    expect(new Set(texts).size).toBe(texts.length);

    const result = auditSplitCustody(tasks);
    expect(result.ok).toBe(true);
    expect(result.errors).toHaveLength(0);
    expect(result.errors).toEqual([]);
    expect(result.commitment.schema).toBe(P73_SPLIT_CUSTODY_SCHEMA);

    for (const split of SPLITS) {
      const splitTasks = tasks.filter((task) => task.split === split);
      const splitClusters = new Set(
        splitTasks.map((task) => task.clusterId),
      );
      expect(splitTasks).toHaveLength(EXPECTED_SPLIT_TASKS);
      expect(splitClusters.size).toBe(EXPECTED_SPLIT_TASKS);
      expect(result.commitment.splitCommitments[split].count).toBe(
        EXPECTED_SPLIT_TASKS,
      );
      expect(result.commitment.splitCommitments[split].clusters).toBe(
        EXPECTED_SPLIT_TASKS,
      );
      expect(result.commitment.splitCommitments[split].sha256).toMatch(
        /^[0-9a-f]{64}$/,
      );
    }

    const splitDigests = SPLITS.map(
      (split) => result.commitment.splitCommitments[split].sha256,
    );
    expect(new Set(splitDigests).size).toBe(SPLITS.length);

    expect(Object.keys(result.commitment.familyCounts).sort()).toEqual(
      [...FAMILIES].sort(),
    );
    for (const family of FAMILIES) {
      const familyCount = result.commitment.familyCounts[family];
      expect(familyCount).toBeDefined();
      for (const split of SPLITS) {
        expect(familyCount?.[split]).toBe(CLUSTERS_PER_FAMILY_PER_SPLIT);
      }
    }

    expect(result.commitment.sealedConfirmationDigest).toMatch(
      /^[0-9a-f]{64}$/,
    );
  });

  test("seals a deterministic confirmation digest independent of task order", () => {
    const tasks = buildCleanCustodyFixture();
    const baseline = buildSealedCommitment(tasks);
    const auditedBaseline = auditSplitCustody(tasks);

    expect(baseline.schema).toBe(P73_SPLIT_CUSTODY_SCHEMA);
    expect(baseline.splitCommitments).toEqual(
      auditedBaseline.commitment.splitCommitments,
    );
    expect(baseline.familyCounts).toEqual(
      auditedBaseline.commitment.familyCounts,
    );
    expect(baseline.sealedConfirmationDigest).toBe(
      auditedBaseline.commitment.sealedConfirmationDigest,
    );

    const reversed = [...tasks].reverse();
    const rotated = [...tasks.slice(17), ...tasks.slice(0, 17)];
    const shuffled = deterministicShuffle(tasks, 0x5eed);
    const permutations: ReadonlyArray<
      readonly [string, CustodyTaskDescriptor[]]
    > = [
      ["reversed", reversed],
      ["rotated", rotated],
      ["shuffled", shuffled],
    ];

    const digests = new Set<string>([baseline.sealedConfirmationDigest]);
    for (const [label, permutation] of permutations) {
      expect(permutation, label).toHaveLength(tasks.length);

      const built = buildSealedCommitment(permutation);
      expect(built.sealedConfirmationDigest, label).toBe(
        baseline.sealedConfirmationDigest,
      );
      expect(built.splitCommitments, label).toEqual(
        baseline.splitCommitments,
      );
      expect(built.familyCounts, label).toEqual(baseline.familyCounts);
      expect(built.schema, label).toBe(P73_SPLIT_CUSTODY_SCHEMA);

      const audited = auditSplitCustody(permutation);
      expect(audited.ok, label).toBe(true);
      expect(audited.errors, label).toEqual([]);
      expect(audited.commitment.sealedConfirmationDigest, label).toBe(
        baseline.sealedConfirmationDigest,
      );
      expect(audited.commitment.splitCommitments, label).toEqual(
        baseline.splitCommitments,
      );
      expect(audited.commitment.familyCounts, label).toEqual(
        baseline.familyCounts,
      );
      digests.add(built.sealedConfirmationDigest);
    }

    expect(digests.size).toBe(1);
    expect(buildSealedCommitment(tasks).sealedConfirmationDigest).toBe(
      baseline.sealedConfirmationDigest,
    );
    expect(auditSplitCustody(tasks).commitment.sealedConfirmationDigest).toBe(
      baseline.sealedConfirmationDigest,
    );
  });

  test("keeps multi-task clusters intact and separates task from cluster counts", () => {
    const tasks = buildMultiTaskClusterFixture();
    const expectedTasksPerSplit = CLUSTERS_PER_FAMILY_PER_SPLIT * (2 + 1);
    const expectedClustersPerSplit =
      CLUSTERS_PER_FAMILY_PER_SPLIT * FAMILIES.length;

    const result = auditSplitCustody(tasks);
    expect(result.ok).toBe(true);
    expect(result.errors).toHaveLength(0);
    expect(result.errors).toEqual([]);

    for (const split of SPLITS) {
      const splitTasks = tasks.filter((task) => task.split === split);
      const splitClusters = new Set(
        splitTasks.map((task) => task.clusterId),
      );
      expect(splitTasks).toHaveLength(expectedTasksPerSplit);
      expect(splitClusters.size).toBe(expectedClustersPerSplit);
      expect(result.commitment.splitCommitments[split].count).toBe(
        expectedTasksPerSplit,
      );
      expect(result.commitment.splitCommitments[split].clusters).toBe(
        expectedClustersPerSplit,
      );
      expect(result.commitment.splitCommitments[split].sha256).toMatch(
        /^[0-9a-f]{64}$/,
      );
    }

    expect(result.commitment.sealedConfirmationDigest).toBe(
      buildSealedCommitment(tasks).sealedConfirmationDigest,
    );
  });
});

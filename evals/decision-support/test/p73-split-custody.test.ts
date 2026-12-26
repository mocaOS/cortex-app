import { describe, expect, test } from "bun:test";

import {
  auditSplitCustody,
  buildSealedCommitment,
  P73_SPLIT_CUSTODY_SCHEMA,
  type CustodySplitName,
  type CustodyTaskDescriptor,
} from "../src/p73-split-custody.ts";

function hashSeed(text: string): number {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function uniqueWords(label: string, count: number): string {
  let state = hashSeed(label) || 1;
  const words: string[] = [];
  const alphabet = "abcdefghijklmnopqrstuvwxyz";
  for (let index = 0; index < count; index += 1) {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    let word = "";
    let value = state;
    for (let letter = 0; letter < 8; letter += 1) {
      word += alphabet.charAt(value % alphabet.length);
      value = Math.floor(value / alphabet.length);
    }
    words.push(word);
  }
  return words.join(" ");
}

function makeTask(
  overrides: Partial<CustodyTaskDescriptor> & {
    opaqueId: string;
    split: CustodySplitName;
  },
): CustodyTaskDescriptor {
  const base: CustodyTaskDescriptor = {
    opaqueId: overrides.opaqueId,
    family: overrides.family ?? "symbol_updates",
    clusterId: overrides.clusterId ?? `cluster-${overrides.opaqueId}`,
    templateId: overrides.templateId ?? `template-${overrides.opaqueId}`,
    repositoryId: overrides.repositoryId ?? `repo-${overrides.opaqueId}`,
    split: overrides.split,
    promptText:
      overrides.promptText ??
      `Apply revision ${overrides.opaqueId} to the ledger and cite evidence ${overrides.opaqueId} ${uniqueWords(`${overrides.opaqueId}:prompt`, 12)}.`,
    documents: overrides.documents ?? [
      {
        id: `doc-${overrides.opaqueId}`,
        text: `Ledger entry ${overrides.opaqueId} records the approved journal amount ${overrides.opaqueId} ${uniqueWords(`${overrides.opaqueId}:doc`, 12)}.`,
        metadata: { source: "ledger" },
      },
    ],
  };
  return { ...base, ...overrides };
}

function cleanTasks(): CustodyTaskDescriptor[] {
  const families = ["symbol_updates", "policy_exceptions"];
  const splits: CustodySplitName[] = [
    "development",
    "calibration",
    "variance_pilot",
    "confirmation",
  ];
  const tasks: CustodyTaskDescriptor[] = [];
  let clusterIndex = 0;
  for (const family of families) {
    for (let i = 0; i < 6; i += 1) {
      const split = splits[clusterIndex % splits.length]!;
      const opaqueId = `task-${family}-${i}`;
      const clusterId = `cluster-${family}-${i}`;
      tasks.push(
        makeTask({
          opaqueId,
          family,
          clusterId,
          split,
          templateId: `template-${family}-${i}`,
          repositoryId: `repo-${family}-${i}`,
        }),
      );
      clusterIndex += 1;
    }
  }
  return tasks;
}

describe("split custody audit over opaque task descriptors", () => {
  test("commits disjoint clean splits deterministically", () => {
    const tasks = cleanTasks();
    const result = auditSplitCustody(tasks);
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.findings).toEqual([]);
    expect(result.commitment.schema).toBe(P73_SPLIT_CUSTODY_SCHEMA);
    expect(result.commitment.schema).toBe("cortex/p73-split-custody@1");

    for (const split of [
      "development",
      "calibration",
      "variance_pilot",
      "confirmation",
    ] as const) {
      const expectedTasks = tasks.filter((task) => task.split === split);
      const commitment = result.commitment.splitCommitments[split];
      expect(commitment.count).toBe(expectedTasks.length);
      expect(commitment.clusters).toBe(
        new Set(expectedTasks.map((task) => task.clusterId)).size,
      );
      expect(commitment.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(result.commitment.sealedConfirmationDigest).toMatch(
      /^[0-9a-f]{64}$/,
    );
    expect(result.commitment.sealedConfirmationDigest).not.toBe(
      result.commitment.splitCommitments.confirmation.sha256,
    );
    expect(result.commitment.familyCounts.symbol_updates).toEqual({
      development: 2,
      calibration: 2,
      variance_pilot: 1,
      confirmation: 1,
    });
    const totalByFamily = Object.values(result.commitment.familyCounts).reduce(
      (sum, counts) =>
        sum +
        counts.development +
        counts.calibration +
        counts.variance_pilot +
        counts.confirmation,
      0,
    );
    expect(totalByFamily).toBe(tasks.length);

    const reversed = auditSplitCustody([...tasks].reverse());
    expect(reversed.commitment).toEqual(result.commitment);
    expect(buildSealedCommitment(tasks)).toEqual(result.commitment);
  });

  test("sealed confirmation digest changes only with confirmation content", () => {
    const tasks = cleanTasks();
    const base = buildSealedCommitment(tasks);
    const confirmationIndex = tasks.findIndex(
      (task) => task.split === "confirmation",
    );
    expect(confirmationIndex).toBeGreaterThanOrEqual(0);
    const modified = tasks.map((task, index) =>
      index === confirmationIndex
        ? { ...task, promptText: `${task.promptText} Amended confirmation note.` }
        : task,
    );
    const changed = buildSealedCommitment(modified);
    expect(changed.splitCommitments.confirmation.sha256).not.toBe(
      base.splitCommitments.confirmation.sha256,
    );
    expect(changed.sealedConfirmationDigest).not.toBe(
      base.sealedConfirmationDigest,
    );
    expect(changed.splitCommitments.development.sha256).toBe(
      base.splitCommitments.development.sha256,
    );
    expect(
      changed.splitCommitments.calibration.sha256,
    ).toBe(base.splitCommitments.calibration.sha256);
  });

  test("enforces zero cluster, template and repository overlap across splits", () => {
    const sharedCluster = [
      makeTask({
        opaqueId: "cluster-dev",
        clusterId: "shared-cluster",
        split: "development",
      }),
      makeTask({
        opaqueId: "cluster-conf",
        clusterId: "shared-cluster",
        split: "confirmation",
      }),
    ];
    const clusterAudit = auditSplitCustody(sharedCluster, {
      minClustersPerFamily: 1,
    });
    expect(clusterAudit.ok).toBe(false);
    const clusterFinding = clusterAudit.errors.find(
      (finding) => finding.code === "cluster_cross_split",
    );
    expect(clusterFinding).toBeDefined();
    expect(clusterFinding?.splitA).toBe("development");
    expect(clusterFinding?.splitB).toBe("confirmation");
    expect(clusterFinding?.ids).toEqual(["cluster-conf", "cluster-dev"]);

    const sharedTemplate = [
      makeTask({
        opaqueId: "template-dev",
        templateId: "shared-template",
        split: "development",
      }),
      makeTask({
        opaqueId: "template-cal",
        templateId: "shared-template",
        split: "calibration",
      }),
    ];
    const templateAudit = auditSplitCustody(sharedTemplate, {
      minClustersPerFamily: 1,
    });
    expect(templateAudit.ok).toBe(false);
    expect(
      templateAudit.errors.some(
        (finding) => finding.code === "template_cross_split",
      ),
    ).toBe(true);

    const sharedRepo = [
      makeTask({
        opaqueId: "repo-dev",
        repositoryId: "shared-repo",
        split: "development",
      }),
      makeTask({
        opaqueId: "repo-pilot",
        repositoryId: "shared-repo",
        split: "variance_pilot",
      }),
    ];
    const repoAudit = auditSplitCustody(sharedRepo, {
      minClustersPerFamily: 1,
    });
    expect(repoAudit.ok).toBe(false);
    const repoFinding = repoAudit.errors.find(
      (finding) => finding.code === "repo_cross_split",
    );
    expect(repoFinding).toBeDefined();
    expect(repoFinding?.splitA).toBe("development");
    expect(repoFinding?.splitB).toBe("variance_pilot");
  });

  test("detects near-duplicate prompts and documents across splits", () => {
    const duplicatedPrompt =
      "Reconcile the quarterly ledger entries for the northern regional office against the signed vendor statement and record every exception.";
    const nearPrompt = duplicatedPrompt.replace("northern", "southern");
    const promptTasks = [
      makeTask({
        opaqueId: "near-prompt-a",
        split: "development",
        promptText: duplicatedPrompt,
      }),
      makeTask({
        opaqueId: "near-prompt-b",
        split: "confirmation",
        promptText: nearPrompt,
      }),
    ];
    const promptAudit = auditSplitCustody(promptTasks, {
      minClustersPerFamily: 1,
    });
    expect(promptAudit.ok).toBe(false);
    const promptFinding = promptAudit.errors.find(
      (finding) => finding.code === "near_duplicate_cross_split",
    );
    expect(promptFinding).toBeDefined();
    expect(promptFinding?.ids).toEqual(["near-prompt-a", "near-prompt-b"]);
    expect(promptFinding?.splitA).toBe("development");
    expect(promptFinding?.splitB).toBe("confirmation");

    const duplicatedDocument =
      "The treasury committee reviewed the revised covenant schedule for the infrastructure bond and approved the adjusted reserve transfer on Friday.";
    const nearDocument = duplicatedDocument.replace("Friday", "Monday");
    const documentTasks = [
      makeTask({
        opaqueId: "near-doc-a",
        split: "calibration",
        promptText: "Summarize the covenant review memo for the treasury committee.",
        documents: [{ id: "memo-a", text: duplicatedDocument }],
      }),
      makeTask({
        opaqueId: "near-doc-b",
        split: "variance_pilot",
        promptText: "Identify the approved reserve transfer from the committee memo.",
        documents: [{ id: "memo-b", text: nearDocument }],
      }),
    ];
    const documentAudit = auditSplitCustody(documentTasks, {
      minClustersPerFamily: 1,
    });
    expect(documentAudit.ok).toBe(false);
    expect(
      documentAudit.errors.some(
        (finding) =>
          finding.code === "near_duplicate_cross_split" &&
          finding.ids.includes("near-doc-a") &&
          finding.ids.includes("near-doc-b"),
      ),
    ).toBe(true);

    const thresholdAudit = auditSplitCustody(promptTasks, {
      minClustersPerFamily: 1,
      nearDuplicateThreshold: 1.01,
    });
    expect(
      thresholdAudit.errors.some(
        (finding) => finding.code === "near_duplicate_cross_split",
      ),
    ).toBe(false);
  });

  test("detects label-bearing metadata and split-identifying tokens", () => {
    const labelTask = makeTask({
      opaqueId: "label-task",
      split: "development",
      documents: [
        {
          id: "label-doc",
          text: "Routine accounting memo with no special tagging.",
          metadata: {
            expectedAnswer: "approve",
            nested: { groundTruth: "yes", gold: "approve" },
          },
        },
      ],
    });
    const labelAudit = auditSplitCustody([labelTask], {
      minClustersPerFamily: 1,
    });
    expect(labelAudit.ok).toBe(false);
    const labelFinding = labelAudit.errors.find(
      (finding) => finding.code === "label_metadata_leak",
    );
    expect(labelFinding).toBeDefined();
    expect(labelFinding?.ids).toEqual(["label-task"]);
    expect(labelFinding?.detail).toContain("expectedAnswer");

    const tokenTextTask = makeTask({
      opaqueId: "token-text-task",
      split: "calibration",
      documents: [
        {
          id: "token-doc",
          text: "This note was prepared for the confirmation split review.",
          metadata: { source: "memo" },
        },
      ],
    });
    const tokenTextAudit = auditSplitCustody([tokenTextTask], {
      minClustersPerFamily: 1,
    });
    expect(
      tokenTextAudit.errors.some(
        (finding) =>
          finding.code === "label_metadata_leak" &&
          finding.ids.includes("token-text-task") &&
          finding.detail.toLowerCase().includes("confirmation"),
      ),
    ).toBe(true);

    const tokenMetadataTask = makeTask({
      opaqueId: "token-meta-task",
      split: "variance_pilot",
      documents: [
        {
          id: "token-meta-doc",
          text: "Neutral memo about reserve balances.",
          metadata: { split: "development" },
        },
      ],
    });
    const tokenMetadataAudit = auditSplitCustody([tokenMetadataTask], {
      minClustersPerFamily: 1,
    });
    expect(
      tokenMetadataAudit.errors.some(
        (finding) =>
          finding.code === "label_metadata_leak" &&
          finding.ids.includes("token-meta-task"),
      ),
    ).toBe(true);
  });

  test("flags families with too few independent clusters", () => {
    const tasks = [
      makeTask({
        opaqueId: "small-a",
        family: "legitimate_refusals",
        clusterId: "small-cluster-a",
        split: "development",
      }),
      makeTask({
        opaqueId: "small-b",
        family: "legitimate_refusals",
        clusterId: "small-cluster-b",
        split: "confirmation",
      }),
    ];
    const defaultAudit = auditSplitCustody(tasks);
    expect(defaultAudit.ok).toBe(false);
    const finding = defaultAudit.errors.find(
      (entry) => entry.code === "insufficient_family_clusters",
    );
    expect(finding).toBeDefined();
    expect(finding?.ids).toEqual(["small-a", "small-b"]);
    expect(finding?.detail).toContain("legitimate_refusals");

    const relaxedAudit = auditSplitCustody(tasks, {
      minClustersPerFamily: 2,
    });
    expect(relaxedAudit.ok).toBe(true);
    expect(
      relaxedAudit.findings.some(
        (entry) => entry.code === "insufficient_family_clusters",
      ),
    ).toBe(false);

    const sixClusters = Array.from({ length: 6 }, (_, index) =>
      makeTask({
        opaqueId: `enough-${index}`,
        family: "legitimate_refusals",
        clusterId: `enough-cluster-${index}`,
        split: (["development", "calibration", "variance_pilot", "confirmation"] as const)[
          index % 4
        ]!,
      }),
    );
    expect(auditSplitCustody(sixClusters).ok).toBe(true);
  });
});

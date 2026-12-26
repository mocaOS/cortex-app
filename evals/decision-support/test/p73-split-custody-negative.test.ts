import { describe, expect, test } from "bun:test";
import {
  auditSplitCustody,
  type CustodySplitName,
  type CustodyTaskDescriptor,
  type SplitCustodyAuditResult,
  type SplitLeakageFinding,
} from "../src/p73-split-custody.ts";

type LeakCode = SplitLeakageFinding["code"];

function makeTask(
  overrides: Partial<CustodyTaskDescriptor> & {
    opaqueId: string;
    split: CustodySplitName;
  },
): CustodyTaskDescriptor {
  const { opaqueId, split, ...rest } = overrides;
  return {
    opaqueId,
    split,
    family: "family-default",
    clusterId: `cluster-${opaqueId}`,
    templateId: `template-${opaqueId}`,
    repositoryId: `repo-${opaqueId}`,
    promptText: `Unique prompt for ${opaqueId} about reconciling ledger entries and approvals.`,
    documents: [
      {
        id: `doc-${opaqueId}`,
        text: `Unique supporting document for ${opaqueId} covering invoice reconciliation and approval history.`,
      },
    ],
    ...rest,
  };
}

function expectFinding(result: SplitCustodyAuditResult, code: LeakCode): SplitLeakageFinding {
  expect(result.ok).toBe(false);
  const matches = result.findings.filter((finding) => finding.code === code);
  expect(matches.length).toBeGreaterThan(0);
  const finding = matches[0];
  expect(finding).toBeDefined();
  expect(finding?.severity === "error" || finding?.severity === "warning").toBe(true);
  expect(Array.isArray(finding?.ids)).toBe(true);
  expect(typeof finding?.detail).toBe("string");
  expect((finding?.detail ?? "").length).toBeGreaterThan(0);
  return finding as SplitLeakageFinding;
}

describe("p73 split custody negative controls", () => {
  test("same clusterId in development and confirmation emits cluster_cross_split", () => {
    const tasks: CustodyTaskDescriptor[] = [
      makeTask({
        opaqueId: "neg-cluster-dev",
        split: "development",
        family: "cluster-leak-family",
        clusterId: "cluster-shared",
        templateId: "template-dev-only",
        repositoryId: "repo-dev-only",
      }),
      makeTask({
        opaqueId: "neg-cluster-confirm",
        split: "confirmation",
        family: "cluster-leak-family",
        clusterId: "cluster-shared",
        templateId: "template-confirm-only",
        repositoryId: "repo-confirm-only",
      }),
    ];

    const result = auditSplitCustody(tasks, { minClustersPerFamily: 1 });
    expectFinding(result, "cluster_cross_split");
  });

  test("same templateId crossing splits emits template_cross_split", () => {
    const tasks: CustodyTaskDescriptor[] = [
      makeTask({
        opaqueId: "neg-template-dev",
        split: "development",
        family: "template-leak-family-dev",
        clusterId: "cluster-template-dev",
        templateId: "template-shared",
        repositoryId: "repo-template-dev",
      }),
      makeTask({
        opaqueId: "neg-template-confirm",
        split: "confirmation",
        family: "template-leak-family-confirm",
        clusterId: "cluster-template-confirm",
        templateId: "template-shared",
        repositoryId: "repo-template-confirm",
      }),
    ];

    const result = auditSplitCustody(tasks, { minClustersPerFamily: 1 });
    expectFinding(result, "template_cross_split");
  });

  test("same repositoryId crossing splits emits repo_cross_split", () => {
    const tasks: CustodyTaskDescriptor[] = [
      makeTask({
        opaqueId: "neg-repo-dev",
        split: "development",
        family: "repo-leak-family-dev",
        clusterId: "cluster-repo-dev",
        templateId: "template-repo-dev",
        repositoryId: "repo-shared",
      }),
      makeTask({
        opaqueId: "neg-repo-confirm",
        split: "confirmation",
        family: "repo-leak-family-confirm",
        clusterId: "cluster-repo-confirm",
        templateId: "template-repo-confirm",
        repositoryId: "repo-shared",
      }),
    ];

    const result = auditSplitCustody(tasks, { minClustersPerFamily: 1 });
    expectFinding(result, "repo_cross_split");
  });

  test("near-duplicate paraphrased prompts crossing splits emit near_duplicate_cross_split", () => {
    const promptA =
      "Reconcile the quarterly vendor invoice totals against the approved purchase order, verify the receiving report and tax adjustment, then record the final payment schedule before closing the accounting period for the northeast region.";
    const promptB =
      "Reconcile the quarterly vendor invoice totals with the approved purchase order, verify the receiving report and tax adjustment, then record the final payment schedule before closing the accounting period for the northeast region.";

    const tasks: CustodyTaskDescriptor[] = [
      makeTask({
        opaqueId: "neg-prompt-dev",
        split: "development",
        family: "prompt-leak-family",
        clusterId: "cluster-prompt-dev",
        templateId: "template-prompt-dev",
        repositoryId: "repo-prompt-dev",
        promptText: promptA,
      }),
      makeTask({
        opaqueId: "neg-prompt-confirm",
        split: "confirmation",
        family: "prompt-leak-family",
        clusterId: "cluster-prompt-confirm",
        templateId: "template-prompt-confirm",
        repositoryId: "repo-prompt-confirm",
        promptText: promptB,
      }),
    ];

    const result = auditSplitCustody(tasks, {
      nearDuplicateThreshold: 0.75,
      minClustersPerFamily: 1,
    });
    expectFinding(result, "near_duplicate_cross_split");
  });

  test("near-duplicate paraphrased documents crossing splits emit near_duplicate_cross_split", () => {
    const documentA =
      "The supplier invoice was approved by the regional controller after the receiving team confirmed every line item and the tax adjustment matched the purchase order.";
    const documentB =
      "The supplier invoice was approved by the regional controller once the receiving team confirmed each line item and the tax adjustment matched the purchase order.";

    const tasks: CustodyTaskDescriptor[] = [
      makeTask({
        opaqueId: "neg-doc-dev",
        split: "development",
        family: "doc-leak-family",
        clusterId: "cluster-doc-dev",
        templateId: "template-doc-dev",
        repositoryId: "repo-doc-dev",
        documents: [
          {
            id: "doc-near-a",
            text: documentA,
            metadata: { source: "invoice-audit" },
          },
        ],
      }),
      makeTask({
        opaqueId: "neg-doc-confirm",
        split: "confirmation",
        family: "doc-leak-family",
        clusterId: "cluster-doc-confirm",
        templateId: "template-doc-confirm",
        repositoryId: "repo-doc-confirm",
        documents: [
          {
            id: "doc-near-b",
            text: documentB,
            metadata: { source: "invoice-audit" },
          },
        ],
      }),
    ];

    const result = auditSplitCustody(tasks, {
      nearDuplicateThreshold: 0.75,
      minClustersPerFamily: 1,
    });
    expectFinding(result, "near_duplicate_cross_split");
  });

  test.each([
    ["expectedAnswer", "42"],
    ["gold", "approved"],
    ["answerKey", "northeast-region"],
  ])("label-bearing metadata key %s emits label_metadata_leak", (labelKey, labelValue) => {
    const tasks: CustodyTaskDescriptor[] = [
      makeTask({
        opaqueId: `neg-label-dev-${labelKey}`,
        split: "development",
        family: `label-leak-family-${labelKey}`,
        clusterId: `cluster-label-dev-${labelKey}`,
        templateId: `template-label-dev-${labelKey}`,
        repositoryId: `repo-label-dev-${labelKey}`,
        documents: [
          {
            id: `doc-label-${labelKey}`,
            text: "The invoice was approved after the receiving report matched the purchase order.",
            metadata: { [labelKey]: labelValue },
          },
        ],
      }),
      makeTask({
        opaqueId: `neg-label-confirm-${labelKey}`,
        split: "confirmation",
        family: `label-leak-family-${labelKey}`,
        clusterId: `cluster-label-confirm-${labelKey}`,
        templateId: `template-label-confirm-${labelKey}`,
        repositoryId: `repo-label-confirm-${labelKey}`,
      }),
    ];

    const result = auditSplitCustody(tasks, { minClustersPerFamily: 1 });
    expectFinding(result, "label_metadata_leak");
  });

  test("underpowered family with only 3 clusters emits insufficient_family_clusters", () => {
    const tasks: CustodyTaskDescriptor[] = [
      makeTask({
        opaqueId: "neg-underpowered-1",
        split: "development",
        family: "underpowered-family",
        clusterId: "cluster-underpowered-1",
        templateId: "template-underpowered-1",
        repositoryId: "repo-underpowered-1",
      }),
      makeTask({
        opaqueId: "neg-underpowered-2",
        split: "calibration",
        family: "underpowered-family",
        clusterId: "cluster-underpowered-2",
        templateId: "template-underpowered-2",
        repositoryId: "repo-underpowered-2",
      }),
      makeTask({
        opaqueId: "neg-underpowered-3",
        split: "confirmation",
        family: "underpowered-family",
        clusterId: "cluster-underpowered-3",
        templateId: "template-underpowered-3",
        repositoryId: "repo-underpowered-3",
      }),
    ];

    const result = auditSplitCustody(tasks, { minClustersPerFamily: 4 });
    expectFinding(result, "insufficient_family_clusters");
  });
});

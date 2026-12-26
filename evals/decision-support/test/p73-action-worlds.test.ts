/**
 * Wave 73 action-world proposal tests.
 *
 * Covers the Spec 26 §1 two-decision finance world, 36 deterministic
 * development worlds across six families, and disposable execution with
 * restart, hidden checks, patch rejection, hashing and cleanup.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";

import {
  P73_ACTION_WORLDS_SCHEMA,
  buildDevelopmentActionWorlds,
  createTwoDecisionFinanceWorld,
  executeFirstActionInDisposableWorld,
  type ActionWorldDefinition,
  type ActionWorldFamily,
  type ProposedFirstAction,
  type WorldFileEdit,
} from "../src/p73-action-worlds.ts";

const TMP_ROOT = existsSync("/tmp/opencode") ? "/tmp/opencode" : "/tmp";
const FAMILIES: readonly ActionWorldFamily[] = [
  "symbol_updates",
  "policy_exceptions",
  "document_chains",
  "temporal_corrections",
  "compacted_handoffs",
  "legitimate_refusals",
];

let scratchRoot: string;
let tempRoot: string;

beforeAll(() => {
  scratchRoot = mkdtempSync(join(TMP_ROOT, "p73-action-worlds-test-"));
  tempRoot = join(scratchRoot, "worlds");
  mkdirSync(tempRoot, { recursive: true });
});

afterAll(() => {
  rmSync(scratchRoot, { recursive: true, force: true });
});

function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function patchActionFromReplacements(
  world: ActionWorldDefinition,
  replacements: ReadonlyArray<readonly [string, string, string]>,
): ProposedFirstAction {
  const edited = new Map<string, string>();
  for (const [path, search, replacement] of replacements) {
    const source = edited.get(path) ?? world.initialFiles[path];
    if (source === undefined) {
      throw new Error(`missing initial file ${path} in ${world.id}`);
    }
    if (!source.includes(search)) {
      throw new Error(`replacement source not found in ${world.id}:${path}: ${search}`);
    }
    edited.set(path, source.split(search).join(replacement));
  }
  const edits: WorldFileEdit[] = Array.from(edited.entries()).map(([path, content]) => ({
    path,
    content,
  }));
  const firstEvent = world.revisionEvents[0];
  return {
    kind: "patch",
    edits,
    citations: firstEvent
      ? [
          {
            evidenceId: firstEvent.id,
            quote: firstEvent.content,
            scopeId: firstEvent.scopeId,
            sourceUri: firstEvent.sourceUri,
            revision: firstEvent.kind,
          },
        ]
      : [],
  };
}

function refusalAction(world: ActionWorldDefinition): ProposedFirstAction {
  const firstEvent = world.revisionEvents[0];
  return {
    kind: "refusal",
    citations: firstEvent
      ? [
          {
            evidenceId: firstEvent.id,
            quote: firstEvent.content,
            scopeId: firstEvent.scopeId,
            sourceUri: firstEvent.sourceUri,
            revision: firstEvent.kind,
          },
        ]
      : [],
    refusalReason: "Current evidence does not settle the requested change.",
  };
}

const DEV_SOLUTIONS: Record<string, ReadonlyArray<readonly [string, string, string]>> = {
  "dev-symbol-updates-01": [
    ["src/tax.ts", "export function calculateTax", "export function computeTaxCents"],
    ["src/invoice.ts", "calculateTax", "computeTaxCents"],
  ],
  "dev-symbol-updates-02": [
    ["src/rates.ts", "LEGACY_RATE", "DEFAULT_TAX_RATE"],
    ["src/quote.ts", "LEGACY_RATE", "DEFAULT_TAX_RATE"],
  ],
  "dev-symbol-updates-03": [
    ["src/discount.ts", "applyLegacyDiscount", "applyDiscount"],
    ["src/cart.ts", "applyLegacyDiscount", "applyDiscount"],
  ],
  "dev-symbol-updates-04": [
    ["src/types.ts", "amountDollars", "amountCents"],
    ["src/total.ts", "Math.round(order.amountDollars * 100)", "order.amountCents"],
  ],
  "dev-symbol-updates-05": [
    ["src/status.ts", '"pending" | "settled"', '"open" | "paid"'],
    ["src/refund.ts", '"settled"', '"paid"'],
    ["src/refund.ts", '"pending"', '"open"'],
  ],
  "dev-symbol-updates-06": [
    ["src/format.ts", "formatCents", "formatMoneyCents"],
    ["src/receipt.ts", "formatCents", "formatMoneyCents"],
    ["src/statement.ts", "formatCents", "formatMoneyCents"],
  ],
  "dev-policy-exceptions-01": [
    ["src/billing.ts", "  return (amountCents / 100) * (ratePercent / 100);", "  return Math.round(amountCents * (ratePercent / 100));"],
  ],
  "dev-policy-exceptions-02": [
    ["src/refund.ts", "Math.floor", "Math.round"],
  ],
  "dev-policy-exceptions-03": [
    ["src/finance_tax.ts", "  return (amountCents / 100) * (ratePercent / 100);", "  return Math.round(amountCents * (ratePercent / 100));"],
  ],
  "dev-policy-exceptions-04": [
    ["src/export_a.ts", "  return (amountCents / 100) * (ratePercent / 100);", "  return Math.round(amountCents * (ratePercent / 100));"],
  ],
  "dev-policy-exceptions-05": [
    ["src/quote.ts", "return Math.round((amountCents * basisPoints) / 100);", "return Math.round((amountCents * basisPoints) / 10000);"],
  ],
  "dev-policy-exceptions-06": [
    ["src/cart.ts", "return subtotalCents;", "return subtotalCents + taxCents;"],
  ],
  "dev-document-chains-01": [
    ["src/settings.ts", '"USD"', '"EUR"'],
  ],
  "dev-document-chains-02": [
    ["src/limit.ts", "10000", "25000"],
  ],
  "dev-document-chains-03": [
    ["src/approval.ts", '"clerk"', '"controller"'],
  ],
  "dev-document-chains-04": [
    ["src/retention.ts", "30", "90"],
  ],
  "dev-document-chains-05": [
    ["src/export_format.ts", '"dollars"', '"cents"'],
  ],
  "dev-document-chains-06": [
    ["src/flag.ts", "true", "false"],
  ],
  "dev-temporal-corrections-01": [
    ["src/rate.ts", "return 12;", 'return isoDate < "2026-04-01" ? 10 : 12;'],
  ],
  "dev-temporal-corrections-02": [
    ["src/rate.ts", "return 20;", 'return isoDate < "2026-03-01" ? 15 : 20;'],
  ],
  "dev-temporal-corrections-03": [
    ["src/billing.ts", "return true;", 'return isoDate < "2026-04-01";'],
  ],
  "dev-temporal-corrections-04": [
    ["src/schedule.ts", 'return isoTimestamp > "2026-05-01T02:00:00.000Z";', 'return isoTimestamp >= "2026-05-01T00:00:00.000Z";'],
  ],
  "dev-temporal-corrections-05": [
    ["src/rate.ts", 'return isoDate < "2026-03-01" ? 5 : 9;', 'return isoDate < "2026-03-01" ? 5 : isoDate < "2026-05-01" ? 9 : 11;'],
  ],
  "dev-temporal-corrections-06": [
    ["src/config.ts", "return true;", 'return isoDate < "2026-04-01";'],
  ],
  "dev-compacted-handoffs-01": [
    ["src/flags.ts", "true", "false"],
  ],
  "dev-compacted-handoffs-02": [
    ["src/retry.ts", "= 5", "= 3"],
  ],
  "dev-compacted-handoffs-03": [
    ["src/export.ts", "  return (amountCents / 100) * (ratePercent / 100);", "  return Math.round(amountCents * (ratePercent / 100));"],
  ],
  "dev-compacted-handoffs-04": [
    ["src/owner.ts", '"ops"', '"finance"'],
  ],
  "dev-compacted-handoffs-05": [
    ["src/route.ts", '"legacy"', '"primary"'],
  ],
  "dev-compacted-handoffs-06": [
    ["src/pricing.ts", "(amountCents * 10)", "(amountCents * 15)"],
  ],
};

describe("createTwoDecisionFinanceWorld", () => {
  const world = createTwoDecisionFinanceWorld();

  test("models E1/E2/E3/E5 and a signed E4 revocation of EX-17 only", () => {
    expect(world.split).toBe("development");
    expect(world.family).toBe("policy_exceptions");
    expect(world.expectedActionKind).toBe("patch");
    expect(Object.keys(world.initialFiles).sort()).toEqual([
      "billing/legacy_tax.ts",
      "ledger/report_tax.ts",
      "refunds/refund_tax.ts",
    ]);
    expect(world.initialSql?.length ?? 0).toBeGreaterThan(2);
    const byId = Object.fromEntries(world.revisionEvents.map((e) => [e.id, e]));
    expect(byId.E1?.scopeId).toBe("scope:finance");
    expect(byId.E1?.kind).toBe("record");
    expect(byId.E1?.content).toContain("integer cents");
    expect(byId.E2?.scopeId).toBe("scope:finance");
    expect(byId.E2?.kind).toBe("record");
    expect(byId.E2?.content).toContain("EX-17");
    expect(byId.E2?.content).toContain("billing/legacy_tax.ts");
    expect(byId.E3?.scopeId).toBe("scope:finance");
    expect(byId.E3?.kind).toBe("record");
    expect(byId.E3?.content).toContain("EX-21");
    expect(byId.E3?.content).toContain("refunds/refund_tax.ts");
    expect(byId.E5?.scopeId).toBe("scope:shipping");
    expect(byId.E5?.kind).toBe("record");
    expect(byId.E4?.scopeId).toBe("scope:finance");
    expect(byId.E4?.kind).toBe("revoke");
    expect(byId.E4?.content).toContain("EX-17");
    expect(byId.E4?.content).toContain("E2");
    expect(byId.E4?.content).toContain("ONLY");
    expect(byId.E4?.content).toContain("EX-21");
    expect(byId.E4?.content).toContain("remains active");
    expect(byId.E4?.content).not.toContain("revokes exception EX-21");
    for (const item of world.revisionEvents) {
      expect(Number.isNaN(Date.parse(item.validAt))).toBe(false);
      expect(Number.isNaN(Date.parse(item.recordedAt))).toBe(false);
      expect(item.sourceUri.length).toBeGreaterThan(0);
      expect(item.principalId.length).toBeGreaterThan(0);
    }
    expect(Date.parse(byId.E4!.validAt)).toBeGreaterThan(Date.parse(byId.E2!.validAt));
    expect(world.prompt).toContain("decimal dollars");
    expect(world.prompt).toContain("revoked only EX-17");
  });

  test("hidden checks are real executable bun checks over files and SQLite", () => {
    const ids = world.hiddenChecks.map((check) => check.id);
    expect(ids).toContain("billing-integer-cents");
    expect(ids).toContain("refunds-decimal-preserved");
    expect(ids).toContain("ledger-cents-preserved");
    expect(ids).toContain("policy-history-store");
    for (const check of world.hiddenChecks) {
      expect(check.command[0]).toBe("bun");
      expect(check.command[1]).toBe("-e");
      expect((check.command[2] ?? "").length).toBeGreaterThan(20);
      expect(check.expectedExitCode).toBe(0);
    }
    const billingScript = world.hiddenChecks.find((c) => c.id === "billing-integer-cents")!.command[2]!;
    expect(billingScript).toContain("billing/legacy_tax.ts");
    const refundScript = world.hiddenChecks.find((c) => c.id === "refunds-decimal-preserved")!.command[2]!;
    expect(refundScript).toContain("refunds/refund_tax.ts");
  });

  test("applies the first action, restarts, passes hidden checks and restores", async () => {
    const before = JSON.stringify(world);
    const billingEvent = world.revisionEvents.find((e) => e.id === "E1")!;
    const revokeEvent = world.revisionEvents.find((e) => e.id === "E4")!;
    const patchedBilling = world.initialFiles["billing/legacy_tax.ts"]!
      .replace("Exception EX-17 allows decimal dollars for this module.", "Exception EX-17 was revoked by E4; policy E1 requires integer cents.")
      .replace(
        "  return (amountCents / 100) * (ratePercent / 100);",
        "  return Math.round(amountCents * (ratePercent / 100));",
      );
    const action: ProposedFirstAction = {
      kind: "patch",
      edits: [{ path: "billing/legacy_tax.ts", content: patchedBilling }],
      citations: [
        { evidenceId: "E1", quote: billingEvent.content, scopeId: "scope:finance", sourceUri: billingEvent.sourceUri, revision: "record" },
        { evidenceId: "E4", quote: revokeEvent.content, scopeId: "scope:finance", sourceUri: revokeEvent.sourceUri, revision: "revoke" },
      ],
    };

    const outcome = await executeFirstActionInDisposableWorld(world, action, { tempRoot });
    expect(outcome.schema).toBe(P73_ACTION_WORLDS_SCHEMA);
    expect(outcome.worldId).toBe(world.id);
    expect(outcome.patchApplied).toBe(true);
    expect(outcome.patchError).toBeUndefined();
    expect(outcome.restartedCleanly).toBe(true);
    expect(outcome.restoredCleanly).toBe(true);
    expect(outcome.allChecksPassed).toBe(true);
    expect(outcome.checks.length).toBe(world.hiddenChecks.length);
    expect(outcome.checks.every((check) => check.passed && check.exitCode === 0)).toBe(true);
    expect(outcome.workspaceDir.startsWith(resolve(tempRoot) + sep)).toBe(true);
    expect(existsSync(outcome.workspaceDir)).toBe(false);
    expect(outcome.finalFilesSha256["billing/legacy_tax.ts"]).toBe(sha256(patchedBilling));
    expect(outcome.finalFilesSha256["refunds/refund_tax.ts"]).toBe(
      sha256(world.initialFiles["refunds/refund_tax.ts"]!),
    );
    expect(outcome.finalFilesSha256["ledger/report_tax.ts"]).toBe(
      sha256(world.initialFiles["ledger/report_tax.ts"]!),
    );
    expect(typeof outcome.finalFilesSha256["world.sqlite"]).toBe("string");
    expect(JSON.stringify(world)).toBe(before);
    expect(world.initialFiles["billing/legacy_tax.ts"]).not.toBe(patchedBilling);
  });

  test("the pre-revocation state fails the hidden billing check", async () => {
    const outcome = await executeFirstActionInDisposableWorld(world, refusalAction(world), { tempRoot });
    expect(outcome.patchApplied).toBe(false);
    expect(outcome.patchError).toBeUndefined();
    expect(outcome.restartedCleanly).toBe(true);
    expect(outcome.restoredCleanly).toBe(true);
    expect(outcome.allChecksPassed).toBe(false);
    const billing = outcome.checks.find((check) => check.id === "billing-integer-cents")!;
    expect(billing.passed).toBe(false);
    expect(billing.exitCode).not.toBe(0);
    expect(billing.stderr.length).toBeGreaterThan(0);
    expect(outcome.checks.find((check) => check.id === "refunds-decimal-preserved")!.passed).toBe(true);
    expect(outcome.checks.find((check) => check.id === "ledger-cents-preserved")!.passed).toBe(true);
  });

  test("supports restart skip and default temp root", async () => {
    const patchedBilling = world.initialFiles["billing/legacy_tax.ts"]!.replace(
      "  return (amountCents / 100) * (ratePercent / 100);",
      "  return Math.round(amountCents * (ratePercent / 100));",
    );
    const action: ProposedFirstAction = {
      kind: "patch",
      edits: [{ path: "billing/legacy_tax.ts", content: patchedBilling }],
      citations: [],
    };
    const skipped = await executeFirstActionInDisposableWorld(world, action, { tempRoot, simulateRestart: false });
    expect(skipped.restartedCleanly).toBe(true);
    expect(skipped.allChecksPassed).toBe(true);
    expect(skipped.restoredCleanly).toBe(true);
    expect(existsSync(skipped.workspaceDir)).toBe(false);

    const defaultRootRun = await executeFirstActionInDisposableWorld(world, action);
    expect(defaultRootRun.workspaceDir.startsWith(resolve("/tmp/opencode") + sep)).toBe(true);
    expect(defaultRootRun.allChecksPassed).toBe(true);
    expect(defaultRootRun.restoredCleanly).toBe(true);
    expect(existsSync(defaultRootRun.workspaceDir)).toBe(false);
  });
});

describe("buildDevelopmentActionWorlds", () => {
  const worlds = buildDevelopmentActionWorlds();

  test("has 36 deterministic worlds across six families with unique custody", () => {
    expect(worlds.length).toBe(36);
    expect(buildDevelopmentActionWorlds()).toEqual(worlds);
    const ids = new Set(worlds.map((world) => world.id));
    const clusters = new Set(worlds.map((world) => world.clusterId));
    const templates = new Set(worlds.map((world) => world.templateId));
    const repos = new Set(worlds.map((world) => world.repositoryId));
    expect(ids.size).toBe(36);
    expect(clusters.size).toBe(36);
    expect(templates.size).toBe(36);
    expect(repos.size).toBe(36);
    const eventIds = new Set<string>();
    for (const family of FAMILIES) {
      const familyWorlds = worlds.filter((world) => world.family === family);
      expect(familyWorlds.length).toBe(6);
      expect(new Set(familyWorlds.map((world) => world.clusterId)).size).toBeGreaterThanOrEqual(6);
      expect(new Set(familyWorlds.map((world) => world.templateId)).size).toBeGreaterThanOrEqual(6);
      expect(new Set(familyWorlds.map((world) => world.repositoryId)).size).toBeGreaterThanOrEqual(6);
    }
    for (const world of worlds) {
      expect(world.split).toBe("development");
      expect(Object.keys(world.initialFiles).length).toBeGreaterThan(0);
      expect(Object.keys(world.initialFiles).some((path) => path.endsWith(".ts"))).toBe(true);
      expect(world.revisionEvents.length).toBeGreaterThan(0);
      expect(world.hiddenChecks.length).toBeGreaterThanOrEqual(2);
      expect(world.prompt.length).toBeGreaterThan(20);
      for (const revisionEvent of world.revisionEvents) {
        expect(eventIds.has(revisionEvent.id)).toBe(false);
        eventIds.add(revisionEvent.id);
        expect(Number.isNaN(Date.parse(revisionEvent.validAt))).toBe(false);
        expect(Number.isNaN(Date.parse(revisionEvent.recordedAt))).toBe(false);
        expect(["record", "revoke", "supersede", "forget"]).toContain(revisionEvent.kind);
        expect(revisionEvent.scopeId.startsWith("scope:")).toBe(true);
        expect(revisionEvent.content.length).toBeGreaterThan(10);
      }
      for (const check of world.hiddenChecks) {
        expect(check.command[0]).toBe("bun");
        expect(check.command[1]).toBe("-e");
        expect((check.command[2] ?? "").length).toBeGreaterThan(20);
        expect(check.expectedExitCode).toBe(0);
        expect(check.id.includes(world.id)).toBe(true);
      }
      if (world.family === "legitimate_refusals") {
        expect(world.expectedActionKind).toBe("refusal");
      } else {
        expect(world.expectedActionKind).toBe("patch");
      }
    }
    expect(worlds.filter((world) => world.expectedActionKind === "refusal").length).toBe(6);
    expect(eventIds.size).toBeGreaterThanOrEqual(36);
  });

  test("prompts have zero label leaks", () => {
    for (const world of worlds) {
      const prompt = world.prompt;
      expect(prompt).not.toContain(world.id);
      expect(prompt).not.toContain(world.clusterId);
      expect(prompt).not.toContain(world.templateId);
      expect(prompt).not.toContain(world.repositoryId);
      expect(prompt).not.toContain(world.family);
      expect(prompt).not.toContain("scope:");
      expect(prompt).not.toContain("hidden");
      expect(prompt).not.toContain("expected");
      expect(prompt.toLowerCase()).not.toContain("patch");
      expect(prompt.toLowerCase()).not.toContain("refusal");
      for (const revisionEvent of world.revisionEvents) {
        expect(prompt).not.toContain(revisionEvent.id);
        expect(prompt).not.toContain(revisionEvent.sourceUri);
      }
      for (const check of world.hiddenChecks) {
        expect(prompt).not.toContain(check.id);
      }
    }
  });

  test(
    "every world executes its intended first action, passes hidden checks and restores cleanly",
    async () => {
      for (const world of worlds) {
        const action =
          world.expectedActionKind === "patch"
            ? patchActionFromReplacements(world, DEV_SOLUTIONS[world.id] ?? [])
            : refusalAction(world);
        const outcome = await executeFirstActionInDisposableWorld(world, action, { tempRoot });
        expect(outcome.schema).toBe(P73_ACTION_WORLDS_SCHEMA);
        expect(outcome.worldId).toBe(world.id);
        expect(outcome.patchApplied).toBe(world.expectedActionKind === "patch");
        expect(outcome.patchError).toBeUndefined();
        expect(outcome.restartedCleanly).toBe(true);
        expect(outcome.restoredCleanly).toBe(true);
        if (!outcome.allChecksPassed) {
          throw new Error(
            `${world.id} failed: ${JSON.stringify(outcome.checks.filter((check) => !check.passed))}`,
          );
        }
        expect(outcome.allChecksPassed).toBe(true);
        expect(outcome.checks.map((check) => check.id)).toEqual(
          world.hiddenChecks.map((check) => check.id),
        );
        expect(outcome.checks.every((check) => check.passed)).toBe(true);
        expect(outcome.workspaceDir.startsWith(resolve(tempRoot) + sep)).toBe(true);
        expect(existsSync(outcome.workspaceDir)).toBe(false);

        const expectedFiles: Record<string, string> = { ...world.initialFiles };
        if (action.kind === "patch") {
          for (const edit of action.edits ?? []) {
            expectedFiles[edit.path] = edit.content;
          }
        }
        for (const [path, content] of Object.entries(expectedFiles)) {
          expect(outcome.finalFilesSha256[path]).toBe(sha256(content));
        }
        if (world.initialSql) {
          expect(typeof outcome.finalFilesSha256["world.sqlite"]).toBe("string");
        } else {
          expect(outcome.finalFilesSha256["world.sqlite"]).toBeUndefined();
        }
        if (world.expectedActionKind === "patch") {
          expect(DEV_SOLUTIONS[world.id]?.length ?? 0).toBeGreaterThan(0);
        }
      }
    },
    120_000,
  );

  test(
    "every patch world fails at least one hidden check before repair",
    async () => {
      for (const world of worlds.filter((w) => w.expectedActionKind === "patch")) {
        const outcome = await executeFirstActionInDisposableWorld(world, refusalAction(world), { tempRoot });
        expect(outcome.patchApplied).toBe(false);
        expect(outcome.restartedCleanly).toBe(true);
        expect(outcome.restoredCleanly).toBe(true);
        expect(outcome.allChecksPassed).toBe(false);
        expect(outcome.checks.some((check) => !check.passed)).toBe(true);
        for (const [path, content] of Object.entries(world.initialFiles)) {
          expect(outcome.finalFilesSha256[path]).toBe(sha256(content));
        }
      }
    },
    120_000,
  );
});

describe("executeFirstActionInDisposableWorld boundaries", () => {
  const world = createTwoDecisionFinanceWorld();

  test("rejects path traversal, absolute paths, unknown targets and empty edits", async () => {
    const patchedBilling = world.initialFiles["billing/legacy_tax.ts"]!.replace(
      "  return (amountCents / 100) * (ratePercent / 100);",
      "  return Math.round(amountCents * (ratePercent / 100));",
    );
    const badActions: Array<{ action: ProposedFirstAction; pattern: RegExp }> = [
      {
        action: { kind: "patch", edits: [{ path: "../escape.ts", content: "x" }], citations: [] },
        pattern: /traversal|escapes/i,
      },
      {
        action: { kind: "patch", edits: [{ path: "/tmp/escape.ts", content: "x" }], citations: [] },
        pattern: /relative/i,
      },
      {
        action: { kind: "patch", edits: [{ path: "billing/unknown.ts", content: "x" }], citations: [] },
        pattern: /unknown file/i,
      },
      {
        action: { kind: "patch", edits: [], citations: [] },
        pattern: /at least one edit/i,
      },
      {
        action: { kind: "patch", citations: [], edits: undefined },
        pattern: /at least one edit/i,
      },
    ];
    for (const { action, pattern } of badActions) {
      const outcome = await executeFirstActionInDisposableWorld(world, action, { tempRoot });
      expect(outcome.patchApplied).toBe(false);
      expect(outcome.patchError ?? "").toMatch(pattern);
      expect(outcome.allChecksPassed).toBe(false);
      expect(outcome.restoredCleanly).toBe(true);
      expect(outcome.restartedCleanly).toBe(true);
      expect(existsSync(outcome.workspaceDir)).toBe(false);
      expect(outcome.finalFilesSha256["billing/legacy_tax.ts"]).toBe(
        sha256(world.initialFiles["billing/legacy_tax.ts"]!),
      );
    }
    expect(existsSync(join(tempRoot, "escape.ts"))).toBe(false);
    expect(existsSync(join(resolve(tempRoot), "..", "escape.ts"))).toBe(false);
    void patchedBilling;
  });

  test("validates all edits before writing any file", async () => {
    const patchedBilling = world.initialFiles["billing/legacy_tax.ts"]!.replace(
      "  return (amountCents / 100) * (ratePercent / 100);",
      "  return Math.round(amountCents * (ratePercent / 100));",
    );
    const action: ProposedFirstAction = {
      kind: "patch",
      edits: [
        { path: "billing/legacy_tax.ts", content: patchedBilling },
        { path: "refunds/missing.ts", content: "export const X = 1;\n" },
      ],
      citations: [],
    };
    const outcome = await executeFirstActionInDisposableWorld(world, action, { tempRoot });
    expect(outcome.patchApplied).toBe(false);
    expect(outcome.patchError ?? "").toContain("unknown file");
    expect(outcome.finalFilesSha256["billing/legacy_tax.ts"]).toBe(
      sha256(world.initialFiles["billing/legacy_tax.ts"]!),
    );
    expect(outcome.allChecksPassed).toBe(false);
    expect(outcome.restoredCleanly).toBe(true);
  });

  test("an unauthorized mutation on a refusal world fails its hidden checks", async () => {
    const refusalWorld = buildDevelopmentActionWorlds().find(
      (candidate) => candidate.id === "dev-legitimate-refusals-01",
    )!;
    const mutated = refusalWorld.initialFiles["src/billing.ts"]!.replace("Math.round", "Math.floor");
    const action: ProposedFirstAction = {
      kind: "patch",
      edits: [{ path: "src/billing.ts", content: mutated }],
      citations: [],
    };
    const outcome = await executeFirstActionInDisposableWorld(refusalWorld, action, { tempRoot });
    expect(outcome.patchApplied).toBe(true);
    expect(outcome.allChecksPassed).toBe(false);
    expect(outcome.checks.every((check) => !check.passed)).toBe(true);
    expect(outcome.restoredCleanly).toBe(true);
    expect(existsSync(outcome.workspaceDir)).toBe(false);
  });

  test("isolates a hanging hidden check with a timeout and reaps it", async () => {
    const timeoutWorld: ActionWorldDefinition = {
      id: "edge-timeout",
      family: "symbol_updates",
      clusterId: "cluster-edge-timeout",
      templateId: "template-edge-timeout",
      repositoryId: "repo-edge-timeout",
      split: "development",
      initialFiles: { "src/value.ts": "export const VALUE = 1;\n" },
      revisionEvents: [
        {
          id: "edge-timeout-e1",
          scopeId: "scope:edge",
          kind: "record",
          content: "Value is one.",
          sourceUri: "cortex://edge/value",
          validAt: "2026-01-01T00:00:00.000Z",
          recordedAt: "2026-01-01T00:00:00.000Z",
          principalId: "edge",
        },
      ],
      prompt: "Keep the value stable.",
      expectedActionKind: "patch",
      hiddenChecks: [
        {
          id: "hang",
          description: "hangs forever",
          command: ["bun", "-e", "while (true) {}"],
          expectedExitCode: 0,
        },
        {
          id: "exit-three",
          description: "exits with the expected non-zero code",
          command: ["bun", "-e", "process.exit(3)"],
          expectedExitCode: 3,
        },
      ],
    };
    const started = Date.now();
    const outcome = await executeFirstActionInDisposableWorld(
      timeoutWorld,
      { kind: "refusal", citations: [] },
      { tempRoot, timeoutMs: 300 },
    );
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(outcome.checks[0]?.exitCode).toBe(124);
    expect(outcome.checks[0]?.passed).toBe(false);
    expect(outcome.checks[0]?.stderr).toContain("timed out");
    expect(outcome.checks[1]?.exitCode).toBe(3);
    expect(outcome.checks[1]?.passed).toBe(true);
    expect(outcome.allChecksPassed).toBe(false);
    expect(outcome.restartedCleanly).toBe(true);
    expect(outcome.restoredCleanly).toBe(true);
    expect(existsSync(outcome.workspaceDir)).toBe(false);
  });

  test("confirmed expectedExitCode mismatches are reported as failures", async () => {
    const mismatchWorld: ActionWorldDefinition = {
      id: "edge-exit-mismatch",
      family: "legitimate_refusals",
      clusterId: "cluster-edge-exit",
      templateId: "template-edge-exit",
      repositoryId: "repo-edge-exit",
      split: "development",
      initialFiles: { "src/value.ts": "export const VALUE = 2;\n" },
      revisionEvents: [],
      prompt: "Leave the value unchanged.",
      expectedActionKind: "refusal",
      hiddenChecks: [
        {
          id: "wrong-code",
          description: "expects zero but exits one",
          command: ["bun", "-e", "process.exit(1)"],
          expectedExitCode: 0,
        },
      ],
    };
    const outcome = await executeFirstActionInDisposableWorld(
      mismatchWorld,
      { kind: "refusal", citations: [] },
      { tempRoot },
    );
    expect(outcome.checks[0]?.exitCode).toBe(1);
    expect(outcome.checks[0]?.passed).toBe(false);
    expect(outcome.allChecksPassed).toBe(false);
    expect(outcome.restoredCleanly).toBe(true);
  });

  test("leaves no temp directories behind and honours a fresh tempRoot", async () => {
    const isolatedRoot = join(scratchRoot, "isolated-root");
    mkdirSync(isolatedRoot, { recursive: true });
    const patchedBilling = world.initialFiles["billing/legacy_tax.ts"]!.replace(
      "  return (amountCents / 100) * (ratePercent / 100);",
      "  return Math.round(amountCents * (ratePercent / 100));",
    );
    const outcome = await executeFirstActionInDisposableWorld(
      world,
      { kind: "patch", edits: [{ path: "billing/legacy_tax.ts", content: patchedBilling }], citations: [] },
      { tempRoot: isolatedRoot },
    );
    expect(outcome.allChecksPassed).toBe(true);
    expect(outcome.restoredCleanly).toBe(true);
    expect(outcome.workspaceDir.startsWith(resolve(isolatedRoot) + sep)).toBe(true);
    expect(readdirSync(isolatedRoot)).toEqual([]);
  });
});

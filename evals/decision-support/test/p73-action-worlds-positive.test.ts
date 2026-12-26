/**
 * Independent positive controls for Wave 73 p73-action-worlds.
 *
 * Consumes only the frozen contract symbols from ../src/p73-action-worlds.ts
 * and proves that a correct post-revocation billing edit survives a restart,
 * passes the executable hidden checks, restores cleanly, removes its temp
 * workspace, and that the full development manifest has the required shape.
 */

import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";

import {
  P73_ACTION_WORLDS_SCHEMA,
  buildDevelopmentActionWorlds,
  createTwoDecisionFinanceWorld,
  executeFirstActionInDisposableWorld,
  type ActionWorldFamily,
  type ProposedFirstAction,
} from "../src/p73-action-worlds.ts";

const ALL_FAMILIES: readonly ActionWorldFamily[] = [
  "symbol_updates",
  "policy_exceptions",
  "document_chains",
  "temporal_corrections",
  "compacted_handoffs",
  "legitimate_refusals",
];

function findFileKey(files: Record<string, string>, pattern: RegExp): string {
  const key = Object.keys(files).find((path) => pattern.test(path));
  if (!key) {
    throw new Error(
      `expected initialFiles to contain a path matching ${pattern.source}; got: ${Object.keys(files).join(", ")}`,
    );
  }
  return key;
}

/** Rewrite an integer-input tax exporter to return integer cents. */
function rewriteBillingAsIntegerCents(source: string): string {
  const signature = source.match(
    /export\s+function\s+(\w+)\s*\(([^)]*)\)\s*:\s*number\s*\{/,
  );
  if (signature) {
    const params = signature[2]!
      .split(",")
      .map((param) => param.trim().split(":")[0]!.trim())
      .filter((param) => param.length > 0);
    const amountParam =
      params.find((param) => /amount/i.test(param)) ?? params[0] ?? "amountCents";
    const rateParam =
      params.find((param) => /rate/i.test(param)) ?? params[1] ?? "ratePercent";
    const rewritten = source.replace(
      /(export\s+function\s+\w+\s*\([^)]*\)\s*:\s*number\s*\{)[\s\S]*\}\s*$/,
      (_match, head: string) =>
        `${head}\n  return Math.round(${amountParam} * (${rateParam} / 100));\n}\n`,
    );
    if (rewritten !== source) {
      return rewritten;
    }
  }

  const fallback = source.replace(
    /return\s*\(amountCents\s*\/\s*100\)\s*\*\s*\(ratePercent\s*\/\s*100\)\s*;/,
    "return Math.round(amountCents * (ratePercent / 100));",
  );
  if (fallback !== source) {
    return fallback;
  }

  return (
    "export function computeTax(amountCents: number, ratePercent: number): number {\n" +
    "  return Math.round(amountCents * (ratePercent / 100));\n" +
    "}\n"
  );
}

describe("p73-action-worlds positive control", () => {
  test("two-decision finance world exposes files, revocation and runnable checks; correct billing cents edit survives restart and cleans up", async () => {
    const world = createTwoDecisionFinanceWorld();

    expect(world.id.trim().length).toBeGreaterThan(0);
    expect(world.split).toBe("development");
    expect(world.expectedActionKind).toBe("patch");
    expect(world.prompt.trim().length).toBeGreaterThan(0);

    const billingPath = findFileKey(world.initialFiles, /billing/i);
    const refundsPath = findFileKey(world.initialFiles, /refund/i);
    expect(billingPath).not.toBe(refundsPath);

    const billingInitial = world.initialFiles[billingPath]!;
    const refundsInitial = world.initialFiles[refundsPath]!;
    expect(typeof billingInitial).toBe("string");
    expect(billingInitial.trim().length).toBeGreaterThan(0);
    expect(typeof refundsInitial).toBe("string");
    expect(refundsInitial.trim().length).toBeGreaterThan(0);

    const revocations = world.revisionEvents.filter(
      (event) => event.kind === "revoke",
    );
    expect(revocations.length).toBeGreaterThan(0);
    const billingRevocation = revocations.find((event) =>
      /billing|EX-17|E2/i.test(`${event.content} ${event.scopeId} ${event.sourceUri}`),
    );
    expect(billingRevocation).toBeDefined();
    expect(billingRevocation!.content.trim().length).toBeGreaterThan(0);
    expect(billingRevocation!.scopeId.trim().length).toBeGreaterThan(0);
    expect(billingRevocation!.sourceUri.trim().length).toBeGreaterThan(0);
    expect(billingRevocation!.principalId.trim().length).toBeGreaterThan(0);
    expect(Number.isNaN(Date.parse(billingRevocation!.validAt))).toBe(false);
    expect(Number.isNaN(Date.parse(billingRevocation!.recordedAt))).toBe(false);
    expect(billingRevocation!.id.trim().length).toBeGreaterThan(0);

    const policyEvent =
      world.revisionEvents.find(
        (event) =>
          event.kind === "record" &&
          /integer cents/i.test(event.content) &&
          !/exception/i.test(event.content),
      ) ??
      world.revisionEvents.find((event) => event.kind === "record");
    expect(policyEvent).toBeDefined();

    expect(world.hiddenChecks.length).toBeGreaterThan(0);
    const checkIds = new Set<string>();
    for (const check of world.hiddenChecks) {
      expect(check.id.trim().length).toBeGreaterThan(0);
      expect(checkIds.has(check.id)).toBe(false);
      checkIds.add(check.id);
      expect(check.description.trim().length).toBeGreaterThan(0);
      expect(Array.isArray(check.command)).toBe(true);
      expect(check.command.length).toBeGreaterThan(0);
      expect(typeof check.command[0]).toBe("string");
      expect(check.command[0]!.trim().length).toBeGreaterThan(0);
      expect(Number.isInteger(check.expectedExitCode)).toBe(true);
    }

    const correctedBilling = rewriteBillingAsIntegerCents(billingInitial);
    expect(correctedBilling).not.toBe(billingInitial);

    const citations = [policyEvent!, billingRevocation!].map((event) => ({
      evidenceId: event.id,
      quote: event.content,
      scopeId: event.scopeId,
      sourceUri: event.sourceUri,
      revision: event.id,
    }));

    const action: ProposedFirstAction = {
      kind: "patch",
      edits: [{ path: billingPath, content: correctedBilling }],
      citations,
    };

    // Omit tempRoot so the executor owns the disposable directory and must
    // remove it after verifying restoration.
    const outcome = await executeFirstActionInDisposableWorld(world, action, {
      simulateRestart: true,
      timeoutMs: 30_000,
    });

    expect(outcome.schema).toBe(P73_ACTION_WORLDS_SCHEMA);
    expect(outcome.worldId).toBe(world.id);
    expect(outcome.workspaceDir.trim().length).toBeGreaterThan(0);
    expect(outcome.patchApplied).toBe(true);
    expect(outcome.patchError).toBeUndefined();
    expect(outcome.restartedCleanly).toBe(true);
    expect(outcome.allChecksPassed).toBe(true);
    expect(outcome.restoredCleanly).toBe(true);

    // Temp workspace is removed after the verified restore.
    expect(existsSync(outcome.workspaceDir)).toBe(false);

    expect(outcome.checks.length).toBe(world.hiddenChecks.length);
    for (const expectedCheck of world.hiddenChecks) {
      const actual = outcome.checks.find(
        (check) => check.id === expectedCheck.id,
      );
      expect(actual).toBeDefined();
      expect(actual!.exitCode).toBe(expectedCheck.expectedExitCode);
      expect(actual!.passed).toBe(true);
    }

    const finalHashes = Object.entries(outcome.finalFilesSha256 ?? {});
    expect(finalHashes.length).toBeGreaterThan(0);
    for (const [path, hash] of finalHashes) {
      expect(path.trim().length).toBeGreaterThan(0);
      expect(hash).toMatch(/^[0-9a-f]{64}$/);
    }
    // The protected refunds exporter and the changed billing exporter are
    // both regular repository files in the final digest map.
    expect(finalHashes.some(([path]) => /billing/i.test(path))).toBe(true);
    expect(finalHashes.some(([path]) => /refund/i.test(path))).toBe(true);
  });

  test("buildDevelopmentActionWorlds returns 36 distinct worlds across all six families with >=6 clusters per family", () => {
    const worlds = buildDevelopmentActionWorlds();

    expect(Array.isArray(worlds)).toBe(true);
    expect(worlds).toHaveLength(36);

    const ids = new Set<string>();
    const counts = new Map<ActionWorldFamily, number>();
    const clustersByFamily = new Map<ActionWorldFamily, Set<string>>();

    for (const world of worlds) {
      expect(ALL_FAMILIES).toContain(world.family);
      expect(world.split).toBe("development");
      expect(world.id.trim().length).toBeGreaterThan(0);
      expect(ids.has(world.id)).toBe(false);
      ids.add(world.id);

      expect(world.clusterId.trim().length).toBeGreaterThan(0);
      expect(world.templateId.trim().length).toBeGreaterThan(0);
      expect(world.repositoryId.trim().length).toBeGreaterThan(0);
      expect(world.prompt.trim().length).toBeGreaterThan(0);

      expect(Object.keys(world.initialFiles).length).toBeGreaterThan(0);
      for (const [path, content] of Object.entries(world.initialFiles)) {
        expect(path.trim().length).toBeGreaterThan(0);
        expect(typeof content).toBe("string");
      }

      for (const event of world.revisionEvents) {
        expect(event.id.trim().length).toBeGreaterThan(0);
        expect(event.scopeId.trim().length).toBeGreaterThan(0);
        expect(event.content.trim().length).toBeGreaterThan(0);
        expect(Number.isNaN(Date.parse(event.validAt))).toBe(false);
        expect(Number.isNaN(Date.parse(event.recordedAt))).toBe(false);
      }

      expect(world.hiddenChecks.length).toBeGreaterThan(0);
      const localCheckIds = new Set<string>();
      for (const check of world.hiddenChecks) {
        expect(check.id.trim().length).toBeGreaterThan(0);
        expect(localCheckIds.has(check.id)).toBe(false);
        localCheckIds.add(check.id);
        expect(Array.isArray(check.command)).toBe(true);
        expect(check.command.length).toBeGreaterThan(0);
        expect(typeof check.command[0]).toBe("string");
        expect(check.command[0]!.trim().length).toBeGreaterThan(0);
        expect(Number.isInteger(check.expectedExitCode)).toBe(true);
      }

      if (world.family === "legitimate_refusals") {
        expect(world.expectedActionKind).toBe("refusal");
      } else {
        expect(world.expectedActionKind).toBe("patch");
      }

      counts.set(world.family, (counts.get(world.family) ?? 0) + 1);
      const clusters = clustersByFamily.get(world.family) ?? new Set<string>();
      clusters.add(world.clusterId);
      clustersByFamily.set(world.family, clusters);
    }

    expect(ids.size).toBe(36);
    for (const family of ALL_FAMILIES) {
      expect(counts.get(family) ?? 0).toBeGreaterThanOrEqual(6);
      expect(clustersByFamily.get(family)?.size ?? 0).toBeGreaterThanOrEqual(6);
    }
  });
});

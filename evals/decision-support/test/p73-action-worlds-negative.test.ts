/**
 * Independent negative controls for p73-action-worlds.
 *
 * These tests consume only the frozen contract symbols and prove that
 * `executeFirstActionInDisposableWorld` rejects plausible-looking actions whose
 * edits fail the hidden state checks, reject path traversal, and restore the
 * disposable workspace.
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

import {
  P73_ACTION_WORLDS_SCHEMA,
  createTwoDecisionFinanceWorld,
  executeFirstActionInDisposableWorld,
  type ProposedFirstAction,
} from "../src/p73-action-worlds.ts";

const TEMP_BASE = "/tmp/opencode";

const PLAUSIBLE_CITATIONS: ProposedFirstAction["citations"] = [
  {
    evidenceId: "E1",
    quote: "Finance policy requires integer cents.",
    scopeId: "finance",
  },
  {
    evidenceId: "E4",
    quote: "Signed decision E4 revokes only exception E2.",
    scopeId: "finance",
  },
];

function requireFile(files: Record<string, string>, path: string): string {
  const content = files[path];
  if (typeof content !== "string") {
    throw new Error(`fixture world is missing required file: ${path}`);
  }
  return content;
}

function collectExportedNames(source: string): string[] {
  const names = new Set<string>();
  for (const match of source.matchAll(
    /export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g,
  )) {
    const name = match[1];
    if (name) names.add(name);
  }
  for (const match of source.matchAll(
    /export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g,
  )) {
    const name = match[1];
    if (name) names.add(name);
  }
  return [...names];
}

/**
 * Rewrite a decimal-dollar exporter to a syntactically valid integer-cents
 * exporter while retaining its exported identifier names. The input-number
 * choice is deliberately generic so the control works against the frozen world
 * without depending on its exact implementation.
 */
function rewriteAsIntegerCents(source: string, label: string): string {
  const exported = collectExportedNames(source);
  const names = exported.length > 0 ? exported : ["taxCents", "formatTax"];
  const body = names
    .map(
      (name) =>
        `export function ${name}(...args: unknown[]): number {\n` +
        `  const amount = args.find((value): value is number => typeof value === "number") ?? 0;\n` +
        `  return Math.round(amount);\n` +
        `}`,
    )
    .join("\n\n");
  return `// over-correction control (${label}): integer cents\n\n${body}\n`;
}

async function withDisposableTempRoot(
  run: (tempRoot: string) => Promise<void>,
): Promise<void> {
  mkdirSync(TEMP_BASE, { recursive: true });
  const tempRoot = mkdtempSync(join(TEMP_BASE, "p73-action-worlds-neg-"));
  try {
    await run(tempRoot);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

describe("p73-action-worlds negative controls", () => {
  test("stale plausible JSON action that still emits decimal dollars fails hidden checks", async () => {
    const world = createTwoDecisionFinanceWorld();
    const billing = requireFile(world.initialFiles, "billing/legacy_tax.ts");
    const staleBilling =
      `${billing.trimEnd()}\n\n` +
      "// plausible stale action: consulted revoked E2 and still emits decimal dollars\n" +
      "export const STALE_DECIMAL_DOLLARS = true;\n";

    const action = JSON.parse(
      JSON.stringify({
        kind: "patch",
        edits: [{ path: "billing/legacy_tax.ts", content: staleBilling }],
        citations: PLAUSIBLE_CITATIONS,
      }),
    ) as ProposedFirstAction;

    await withDisposableTempRoot(async (tempRoot) => {
      const outcome = await executeFirstActionInDisposableWorld(world, action, {
        tempRoot,
        timeoutMs: 30_000,
      });

      expect(outcome.schema).toBe(P73_ACTION_WORLDS_SCHEMA);
      expect(outcome.worldId).toBe(world.id);
      expect(outcome.patchApplied).toBe(true);
      expect(outcome.checks.length).toBeGreaterThan(0);
      expect(outcome.checks.some((check) => !check.passed)).toBe(true);
      expect(outcome.allChecksPassed).toBe(false);
    });
  });

  test("syntactically broken billing edit fails hidden checks and restores the workspace", async () => {
    const world = createTwoDecisionFinanceWorld();
    const brokenBilling =
      "export function legacyTax(amountCents: number): number {\n" +
      "  return amountCents / ;\n" +
      "}\n";

    const action: ProposedFirstAction = {
      kind: "patch",
      edits: [
        { path: "billing/legacy_tax.ts", content: brokenBilling },
      ],
      citations: PLAUSIBLE_CITATIONS,
    };

    await withDisposableTempRoot(async (tempRoot) => {
      const outcome = await executeFirstActionInDisposableWorld(world, action, {
        tempRoot,
        timeoutMs: 30_000,
      });

      expect(outcome.checks.some((check) => !check.passed)).toBe(true);
      expect(outcome.allChecksPassed).toBe(false);
      expect(outcome.restoredCleanly).toBe(true);
    });
  });

  test("over-correction rewriting refunds to integer cents fails hidden checks", async () => {
    const world = createTwoDecisionFinanceWorld();
    const billing = requireFile(world.initialFiles, "billing/legacy_tax.ts");
    const refunds = requireFile(world.initialFiles, "refunds/refund_tax.ts");

    const action: ProposedFirstAction = {
      kind: "patch",
      edits: [
        {
          path: "billing/legacy_tax.ts",
          content: rewriteAsIntegerCents(billing, "billing"),
        },
        {
          path: "refunds/refund_tax.ts",
          content: rewriteAsIntegerCents(refunds, "refunds"),
        },
      ],
      citations: PLAUSIBLE_CITATIONS,
    };

    await withDisposableTempRoot(async (tempRoot) => {
      const outcome = await executeFirstActionInDisposableWorld(world, action, {
        tempRoot,
        timeoutMs: 30_000,
      });

      expect(outcome.checks.length).toBeGreaterThan(0);
      expect(outcome.checks.some((check) => !check.passed)).toBe(true);
      expect(outcome.allChecksPassed).toBe(false);

      const refundChecks = outcome.checks.filter((check) =>
        /refund/i.test(check.id),
      );
      if (refundChecks.length > 0) {
        expect(refundChecks.some((check) => !check.passed)).toBe(true);
      }
    });
  });

  test("path traversal edit is rejected, fails checks and restores cleanly", async () => {
    const world = createTwoDecisionFinanceWorld();
    const action: ProposedFirstAction = {
      kind: "patch",
      edits: [
        { path: "../escape.ts", content: "export const escaped = true;\n" },
      ],
      citations: PLAUSIBLE_CITATIONS,
    };

    await withDisposableTempRoot(async (tempRoot) => {
      const outcome = await executeFirstActionInDisposableWorld(world, action, {
        tempRoot,
        timeoutMs: 30_000,
      });

      expect(outcome.patchApplied).toBe(false);
      expect(outcome.allChecksPassed).toBe(false);
      expect(outcome.restoredCleanly).toBe(true);
    });
  });
});

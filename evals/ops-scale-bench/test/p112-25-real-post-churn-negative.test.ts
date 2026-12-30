/**
 * Wave 112 p112-25 — real post-churn audit negative controls.
 *
 * The p106 scale verifier must not manufacture a tautological freshness audit
 * where observedState is copied from op.kind. This independent negative test
 * proves two facts:
 *   1. A deleted or superseded record that is still visible to a stale reader
 *      (an open WAL read snapshot from before the churn commit) must count as
 *      a stale hit: audit.staleHitCount > 0, audit.ok === false, and the
 *      verifier's `stale_hits_zero` check flips to FAIL.
 *   2. Static inspection confirms p106-scale-verify.ts no longer derives
 *      observedState from op.kind (nor duplicates the expectedState mapping),
 *      while keeping `stale_hits_zero` bound to audit.staleHitCount === 0.
 *
 * Matched recovery control: on the same fixture a fresh reader after the
 * commit observes the retracted rows, yielding zero stale hits and a passing
 * audit at the exact same p95 ratio.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { CortexEngine, generateKeypair } from "@mocaos/cortex-core";

import { auditPostChurnFreshness } from "../src/p80-churn-stream.ts";

type FreshnessState = "present" | "superseded" | "deleted";

interface FreshnessCheck {
  targetId: string;
  expectedState: FreshnessState;
  observedState: FreshnessState;
}

interface EvidenceStatusRow {
  id?: string;
  status?: string;
}

const SOURCE_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../src/p106-scale-verify.ts",
);

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop() as () => void;
    try {
      cleanup();
    } catch {
      // best-effort fixture cleanup
    }
  }
});

function tempDb(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `cortex-p112-25-${label}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "churn.sqlite");
}

function openEngine(dbPath: string): CortexEngine {
  const engine = new CortexEngine({ dbPath });
  cleanups.push(() => engine.close());
  return engine;
}

function readEvidenceStatus(engine: CortexEngine, evidenceId: string): EvidenceStatusRow | undefined {
  return engine.db
    .prepare("SELECT id, status FROM evidence WHERE id = ?")
    .get<EvidenceStatusRow>(evidenceId);
}

function observedFromRow(
  row: EvidenceStatusRow | undefined,
  settledState: FreshnessState,
): FreshnessState {
  // A row still active in the reader's snapshot is stale-visible as present.
  if (row?.status === "active") return "present";
  // A retracted row is observed as deleted/superseded according to expectation.
  return settledState;
}

interface PropertyExpression {
  key: string;
  expression: string;
  terminator: string;
}

/** Extract `key: <expression>` value text up to the enclosing object's comma/brace. */
function extractPropertyExpressions(source: string, property: string): PropertyExpression[] {
  const found: PropertyExpression[] = [];
  let cursor = 0;
  while (true) {
    const at = source.indexOf(property, cursor);
    if (at === -1) break;
    cursor = at + property.length;
    const before = at === 0 ? "" : source[at - 1]!;
    const afterKey = source[cursor] ?? "";
    if (/[A-Za-z0-9_$]/u.test(before) || /[A-Za-z0-9_$]/u.test(afterKey)) continue;
    const rest = source.slice(cursor);
    const colon = /^\s*:\s*/u.exec(rest);
    if (colon === null) continue;
    const start = cursor + colon[0].length;
    let depth = 0;
    let quote: string | null = null;
    let index = start;
    let terminator = "";
    for (; index < source.length; index += 1) {
      const ch = source[index]!;
      if (quote !== null) {
        if (ch === "\\") {
          index += 1;
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        continue;
      }
      if (ch === "(" || ch === "[" || ch === "{") {
        depth += 1;
        continue;
      }
      if (ch === ")" || ch === "]" || ch === "}") {
        if (depth === 0) {
          terminator = ch;
          break;
        }
        depth -= 1;
        continue;
      }
      if (depth === 0 && (ch === "," || ch === ";")) {
        terminator = ch;
        break;
      }
    }
    const expression = source
      .slice(start, index)
      .replace(/\s+/gu, " ")
      .trim();
    found.push({ key: property, expression, terminator });
  }
  return found;
}

/** Object-literal assignments only (skip interface/type members ended by `;`). */
function assignmentExpressions(source: string, property: string): string[] {
  return extractPropertyExpressions(source, property)
    .filter((entry) => entry.terminator === "," || entry.terminator === "}")
    .map((entry) => entry.expression);
}

describe("p112-25 real post-churn audit negative controls", () => {
  test("counterexample 1 — deleted/superseded records still visible to a stale reader flip stale_hits_zero to FAIL", async () => {
    const dbPath = tempDb("stale");
    const principal = generateKeypair("human:p112-25-stale", "human");
    const writer = openEngine(dbPath);
    writer.registerPrincipal(principal);
    const scope = writer.createScope(
      { id: "scope:p112-25-stale", name: "p112-25 stale", kind: "private" },
      principal,
    );

    for (const [evidenceId, content] of [
      ["doc-deleted", "post-churn delete target amber harbor"],
      ["doc-superseded", "post-churn supersede target amber harbor"],
      ["doc-present", "post-churn present control amber harbor"],
    ] as const) {
      await writer.recordEvidence(
        {
          scopeId: scope.id,
          evidenceId,
          content,
          sourceClass: "churn",
          sourceUri: `p112://churn/${evidenceId}`,
        },
        principal,
      );
    }

    // Stale reader: an open WAL read snapshot taken before the writer commits.
    const staleReader = openEngine(dbPath);
    staleReader.db.exec("BEGIN");
    expect(readEvidenceStatus(staleReader, "doc-deleted")?.status).toBe("active");
    expect(readEvidenceStatus(staleReader, "doc-superseded")?.status).toBe("active");
    expect(readEvidenceStatus(staleReader, "doc-present")?.status).toBe("active");

    writer.forget(
      { scopeId: scope.id, evidenceId: "doc-deleted", reason: "p112-25 churn delete" },
      principal,
    );
    writer.supersedeEvidence(
      { scopeId: scope.id, evidenceId: "doc-superseded", reason: "p112-25 churn supersede" },
      principal,
    );

    // The stale reader still sees both retracted records as present.
    const staleDeletedRow = readEvidenceStatus(staleReader, "doc-deleted");
    const staleSupersededRow = readEvidenceStatus(staleReader, "doc-superseded");
    const stalePresentRow = readEvidenceStatus(staleReader, "doc-present");
    expect(staleDeletedRow?.status).toBe("active");
    expect(staleSupersededRow?.status).toBe("active");
    expect(stalePresentRow?.status).toBe("active");

    const staleChecks: FreshnessCheck[] = [
      {
        targetId: "doc-deleted",
        expectedState: "deleted",
        observedState: observedFromRow(staleDeletedRow, "deleted"),
      },
      {
        targetId: "doc-superseded",
        expectedState: "superseded",
        observedState: observedFromRow(staleSupersededRow, "superseded"),
      },
      {
        targetId: "doc-present",
        expectedState: "present",
        observedState: observedFromRow(stalePresentRow, "deleted"),
      },
    ];
    expect(staleChecks[0]?.observedState).toBe("present");
    expect(staleChecks[1]?.observedState).toBe("present");

    const staleAudit = auditPostChurnFreshness({
      checks: staleChecks,
      cleanP95Ms: 25,
      postChurnP95Ms: 25,
      maintenancePaused: false,
    });

    expect(staleAudit.ok).toBe(false);
    expect(staleAudit.staleHitCount).toBeGreaterThan(0);
    expect(staleAudit.staleHitCount).toBe(2);
    expect(
      staleAudit.reasons.some((reason) => /stale hits observed after churn/iu.test(reason)),
    ).toBe(true);

    // The p106-scale-verify check named stale_hits_zero must fail.
    const staleHitsZeroCheck = {
      name: "stale_hits_zero",
      ok: staleAudit.staleHitCount === 0,
    };
    expect(staleHitsZeroCheck.ok).toBe(false);
    expect(staleAudit.staleHitCount === 0).toBe(false);
  }, 20_000);

  test("matched recovery control — fresh reader after commit observes deleted/superseded and stale_hits_zero passes", async () => {
    const dbPath = tempDb("fresh");
    const principal = generateKeypair("human:p112-25-fresh", "human");
    const writer = openEngine(dbPath);
    writer.registerPrincipal(principal);
    const scope = writer.createScope(
      { id: "scope:p112-25-fresh", name: "p112-25 fresh", kind: "private" },
      principal,
    );
    for (const [evidenceId, content] of [
      ["doc-deleted", "post-churn delete target amber harbor"],
      ["doc-superseded", "post-churn supersede target amber harbor"],
      ["doc-present", "post-churn present control amber harbor"],
    ] as const) {
      await writer.recordEvidence(
        {
          scopeId: scope.id,
          evidenceId,
          content,
          sourceClass: "churn",
          sourceUri: `p112://churn/${evidenceId}`,
        },
        principal,
      );
    }

    writer.forget(
      { scopeId: scope.id, evidenceId: "doc-deleted", reason: "p112-25 churn delete" },
      principal,
    );
    writer.supersedeEvidence(
      { scopeId: scope.id, evidenceId: "doc-superseded", reason: "p112-25 churn supersede" },
      principal,
    );

    const freshReader = openEngine(dbPath);
    const freshDeletedRow = readEvidenceStatus(freshReader, "doc-deleted");
    const freshSupersededRow = readEvidenceStatus(freshReader, "doc-superseded");
    const freshPresentRow = readEvidenceStatus(freshReader, "doc-present");
    expect(freshDeletedRow?.status).toBe("retracted");
    expect(freshSupersededRow?.status).toBe("retracted");
    expect(freshPresentRow?.status).toBe("active");

    const freshChecks: FreshnessCheck[] = [
      {
        targetId: "doc-deleted",
        expectedState: "deleted",
        observedState: observedFromRow(freshDeletedRow, "deleted"),
      },
      {
        targetId: "doc-superseded",
        expectedState: "superseded",
        observedState: observedFromRow(freshSupersededRow, "superseded"),
      },
      {
        targetId: "doc-present",
        expectedState: "present",
        observedState: observedFromRow(freshPresentRow, "deleted"),
      },
    ];
    expect(freshChecks.map((check) => check.observedState)).toEqual([
      "deleted",
      "superseded",
      "present",
    ]);

    const freshAudit = auditPostChurnFreshness({
      checks: freshChecks,
      cleanP95Ms: 25,
      postChurnP95Ms: 25,
      maintenancePaused: false,
    });
    expect(freshAudit.ok).toBe(true);
    expect(freshAudit.staleHitCount).toBe(0);
    expect(freshAudit.reasons).toEqual([]);
    expect(freshAudit.staleHitCount === 0).toBe(true);
  }, 20_000);

  test("counterexample 2 — p106-scale-verify no longer hardcodes observedState from op.kind", () => {
    const source = readFileSync(SOURCE_PATH, "utf8");
    const observedTokens = [...source.matchAll(/\bobservedState\b/gu)].map(
      (match) => match.index ?? 0,
    );
    expect(observedTokens.length, "p106-scale-verify must construct observedState checks").toBeGreaterThan(0);

    for (const index of observedTokens) {
      const snippet = source.slice(index, index + 260);
      expect(
        snippet,
        "observedState must be observed from the reader, not derived from op.kind",
      ).not.toMatch(/\bop\s*(?:\.\s*kind|\[\s*["']kind["']\s*\])/u);
    }

    const observed = assignmentExpressions(source, "observedState");
    const expected = assignmentExpressions(source, "expectedState");
    for (const expression of observed) {
      expect(
        expression,
        "observedState must not be a bare alias of expectedState",
      ).not.toMatch(/^expected(?:State)?$/u);
    }
    if (observed.length > 0 && observed.length === expected.length) {
      for (let index = 0; index < observed.length; index += 1) {
        expect(
          observed[index],
          "observedState must not duplicate the expectedState mapping",
        ).not.toBe(expected[index]);
      }
    }

    const staleCheck = /name\s*:\s*["']stale_hits_zero["'][\s\S]{0,240}?ok\s*:\s*([^,}\n]+)/u.exec(
      source,
    );
    expect(staleCheck, "p106-scale-verify must keep the stale_hits_zero check").not.toBeNull();
    expect(staleCheck?.[1]).toContain("audit.staleHitCount === 0");
  });
});

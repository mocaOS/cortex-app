/**
 * Wave 79 — Code identifier ranking independent positive control.
 *
 * Imports only the frozen consumer surface from
 * `../src/p79-code-identifier-ranking.ts` and checks that:
 *  - qualified symbols (`billing::LedgerV2.compute_cents`) and versioned
 *    paths (`v2.4.1/api/orders.ts`) resolve independently of surrounding
 *    punctuation;
 *  - punctuation differences between query and document preserve every exact
 *    query identifier at exactMatchRatio 1.0 with at least one matched
 *    versioned path;
 *  - a fresh transfer suite with an independent custody digest audits valid
 *    without development reuse or benchmark-specific routing.
 */

import { describe, expect, test } from "bun:test";

import {
  P79_CODE_IDENTIFIER_SCHEMA,
  auditTransferSuiteCustody,
  extractExactCodeIdentifiers,
  scoreExactCodeIdentifierPreservation,
  type CodeIdentifierMatchResult,
  type TransferCustodyAudit,
} from "../src/p79-code-identifier-ranking.ts";

const QUALIFIED_SYMBOL = "billing::LedgerV2.compute_cents";
const VERSIONED_PATH = "v2.4.1/api/orders.ts";

describe("p79-code-identifier-ranking positive control", () => {
  test("resolves qualified symbols and versioned paths across punctuation", () => {
    const extracted = extractExactCodeIdentifiers(
      `Patch ${QUALIFIED_SYMBOL}() for \`${VERSIONED_PATH}\`; verify [${QUALIFIED_SYMBOL}].`,
    );

    expect(extracted).toContain(QUALIFIED_SYMBOL);
    expect(extracted).toContain(VERSIONED_PATH);
    for (const identifier of extracted) {
      expect(identifier.length).toBeGreaterThan(0);
      expect(identifier).toMatch(/[A-Za-z0-9]/);
      expect(identifier).toBe(identifier.trim());
    }
  });

  test("preserves exact identifiers at ratio 1.0 when punctuation differs", () => {
    const query = `Fix ${QUALIFIED_SYMBOL}() in \`${VERSIONED_PATH}\`?`;
    const documentText = `Fix (${QUALIFIED_SYMBOL}) in ${VERSIONED_PATH}, where [${QUALIFIED_SYMBOL}] updates the ledger.`;

    const result: CodeIdentifierMatchResult =
      scoreExactCodeIdentifierPreservation(query, documentText);

    expect(result.schema).toBe(P79_CODE_IDENTIFIER_SCHEMA);
    expect(result.schema).toBe("cortex/p79-code-identifier@1");
    expect(result.queryIdentifiers).toContain(QUALIFIED_SYMBOL);
    expect(result.queryIdentifiers).toContain(VERSIONED_PATH);
    expect(result.matchedIdentifiers).toContain(QUALIFIED_SYMBOL);
    expect(result.matchedIdentifiers).toContain(VERSIONED_PATH);
    expect(result.exactMatchRatio).toBe(1.0);
    expect(result.versionedPathsMatched.length).toBeGreaterThanOrEqual(1);
    expect(result.queryIdentifiers.length).toBeGreaterThan(0);
    expect(result.matchedIdentifiers.length).toBeGreaterThan(0);
    for (const identifier of result.queryIdentifiers) {
      expect(result.matchedIdentifiers).toContain(identifier);
    }
  });

  test("accepts fresh transfer suite custody with an independent digest", () => {
    const audit: TransferCustodyAudit = auditTransferSuiteCustody({
      suiteId: "suite:p79-transfer-fresh-code",
      devSuiteIds: ["suite:p79-dev-code-a", "suite:p79-dev-code-b"],
      benchmarkSpecificRoutingDetected: false,
      independentCustodyDigest:
        "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    });

    expect(audit.schema).toBe(P79_CODE_IDENTIFIER_SCHEMA);
    expect(audit.valid).toBe(true);
    expect(audit.devReuseDetected).toBe(false);
    expect(audit.benchmarkRoutingDetected).toBe(false);
    expect(Array.isArray(audit.reasons)).toBe(true);
    for (const reason of audit.reasons) {
      expect(typeof reason).toBe("string");
    }
  });
});

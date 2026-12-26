/**
 * Independent negative/failure controls for canonical MCP proof projection.
 *
 * Imports only the frozen contract from "../src/p75-proof-projection.ts" and
 * verifies fail-closed behavior for:
 *   1. stripped/non-canonical scope prefixes ("team:orders", "private"),
 *   2. wildcard scopes unless explicitly allowed,
 *   3. bare-string quotes, empty quote text and quotes missing `evidence_id`.
 */

import { describe, expect, test } from "bun:test";

import {
  P75_MCP_PROOF_SCHEMA,
  validateCanonicalQuoteObjects,
  validateCanonicalScopeIdStrict,
} from "../src/p75-proof-projection.ts";

const VALID_QUOTE = {
  evidence_id: "ev_01H8ZQ4C7V9M2K3P",
  quote: "finance totals must use integer cents",
};

describe("p75 proof projection independent negative controls", () => {
  test("pins the frozen proof schema id", () => {
    expect(P75_MCP_PROOF_SCHEMA).toBe("cortex/p75-mcp-proof@1");
  });

  test("rejects stripped scope prefixes team:orders and private", () => {
    for (const stripped of ["team:orders", "private"]) {
      const check = validateCanonicalScopeIdStrict(stripped);
      expect(check.ok).toBe(false);
      expect(check.code).toBe("invalid_scope_prefix");
      if (check.message !== undefined) {
        expect(typeof check.message).toBe("string");
      }
    }
  });

  test("rejects wildcard scope unless allowWildcard is true", () => {
    const implicit = validateCanonicalScopeIdStrict("*");
    expect(implicit.ok).toBe(false);
    expect(implicit.code).toBe("invalid_scope_prefix");

    const explicitFalse = validateCanonicalScopeIdStrict("*", {
      allowWildcard: false,
    });
    expect(explicitFalse.ok).toBe(false);
    expect(explicitFalse.code).toBe("invalid_scope_prefix");

    const allowed = validateCanonicalScopeIdStrict("*", {
      allowWildcard: true,
    });
    expect(allowed.ok).toBe(true);
    expect(allowed.code).toBeUndefined();
  });

  test("accepts canonical scope: prefixed ids as a rejection boundary control", () => {
    for (const canonical of ["scope:private", "scope:team:orders"]) {
      const check = validateCanonicalScopeIdStrict(canonical);
      expect(check.ok).toBe(true);
      expect(check.code).toBeUndefined();
    }
  });

  test("rejects bare-string quotes even alongside a valid quote object", () => {
    const bareOnly = validateCanonicalQuoteObjects(["exact quote"]);
    expect(bareOnly.ok).toBe(false);
    expect(bareOnly.code).toBe("bare_string_quote_rejected");

    const mixed = validateCanonicalQuoteObjects([VALID_QUOTE, "exact quote"]);
    expect(mixed.ok).toBe(false);
    expect(mixed.code).toBe("bare_string_quote_rejected");
  });

  test("rejects empty quote text", () => {
    const emptyText = validateCanonicalQuoteObjects([
      { evidence_id: VALID_QUOTE.evidence_id, quote: "" },
    ]);
    expect(emptyText.ok).toBe(false);
    expect(emptyText.code).toBe("empty_quote");
  });

  test("rejects a quote object missing evidence_id", () => {
    const missing = validateCanonicalQuoteObjects([
      { quote: "exact quote" },
    ]);
    expect(missing.ok).toBe(false);
    expect(missing.code).toBe("missing_evidence_id");
  });

  test("accepts canonical evidence_id-pinned quote objects as a boundary control", () => {
    const valid = validateCanonicalQuoteObjects([VALID_QUOTE]);
    expect(valid.ok).toBe(true);
    expect(valid.code).toBeUndefined();
  });
});

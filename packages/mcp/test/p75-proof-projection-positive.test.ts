/**
 * Independent positive control for the p75 MCP proof-projection contract.
 *
 * Exercises valid canonical scopes, valid evidence-pinned quote objects, and
 * non-mutative attachment of clarification_needed and living_blocks fields.
 */

import { describe, expect, test } from "bun:test";

import {
  P75_MCP_PROOF_SCHEMA,
  attachCanonicalRecallProofFields,
  validateCanonicalQuoteObjects,
  validateCanonicalScopeIdStrict,
  type CanonicalRecallProofFields,
  type CanonicalScopeCheck,
} from "../src/p75-proof-projection.ts";

const VALID_SCOPES = [
  "scope:private",
  "scope:team:orders",
  "sc_a1b2c3d4",
] as const;

describe("p75 MCP proof projection positive control", () => {
  test("schema constant identifies the canonical MCP proof contract", () => {
    expect(P75_MCP_PROOF_SCHEMA).toBe("cortex/p75-mcp-proof@1");
  });

  test("valid canonical scopes pass and preserve the exact scope id", () => {
    for (const scopeId of VALID_SCOPES) {
      const check: CanonicalScopeCheck = validateCanonicalScopeIdStrict(scopeId);
      expect(check.ok).toBe(true);
      expect(check.scopeId).toBe(scopeId);
      expect(check.code).toBeUndefined();
    }

    const wildcard: CanonicalScopeCheck = validateCanonicalScopeIdStrict("*", {
      allowWildcard: true,
    });
    expect(wildcard.ok).toBe(true);
    expect(wildcard.scopeId).toBe("*");
    expect(wildcard.code).toBeUndefined();
  });

  test("valid quote objects with evidence ids pass", () => {
    const result = validateCanonicalQuoteObjects([
      { evidence_id: "ev_12345678", quote: "integer cents" },
    ]);
    expect(result.ok).toBe(true);
    expect(result.code).toBeUndefined();

    const multiple = validateCanonicalQuoteObjects([
      { evidence_id: "ev_12345678", quote: "integer cents" },
      {
        evidence_id: "ev_87654321",
        quote: "billing legacy tax returns decimal dollars",
      },
    ]);
    expect(multiple.ok).toBe(true);
    expect(multiple.code).toBeUndefined();
  });

  test("attachCanonicalRecallProofFields attaches both proof fields non-mutatively", () => {
    const structuredContent: Record<string, unknown> = {
      status: "ok",
      items: [{ id: "bl_orders_currency", title: "Orders ledger currency" }],
    };
    const clarificationNeeded: CanonicalRecallProofFields["clarification_needed"] =
      {
        questions: [
          "Should team orders use integer cents or decimal dollars?",
        ],
        reason: "ambiguous_exception_scope",
      };
    const livingBlocks: CanonicalRecallProofFields["living_blocks"] = {
      blocks: [
        {
          id: "bl_orders_currency",
          status: "current",
          dependencies: ["ev_12345678"],
        },
      ],
    };
    const response = { clarificationNeeded, livingBlocks };
    const structuredBefore = JSON.stringify(structuredContent);
    const responseBefore = JSON.stringify(response);

    const attached = attachCanonicalRecallProofFields(
      structuredContent,
      response,
    );

    expect(attached).not.toBe(structuredContent);
    expect(attached.status).toBe("ok");
    expect(attached.items).toEqual([
      { id: "bl_orders_currency", title: "Orders ledger currency" },
    ]);
    expect(attached.clarification_needed).toEqual(clarificationNeeded);
    expect(attached.living_blocks).toEqual(livingBlocks);

    expect(JSON.stringify(structuredContent)).toBe(structuredBefore);
    expect(JSON.stringify(response)).toBe(responseBefore);
    expect("clarification_needed" in structuredContent).toBe(false);
    expect("living_blocks" in structuredContent).toBe(false);
  });

  test("attachCanonicalRecallProofFields falls back to nested explanation clarification", () => {
    const structuredContent: Record<string, unknown> = { status: "ok" };
    const clarificationNeeded: CanonicalRecallProofFields["clarification_needed"] =
      {
        questions: ["Which scope owns the billing exception?"],
        reason: "missing_scope",
      };
    const livingBlocks: CanonicalRecallProofFields["living_blocks"] = {
      blocks: [{ id: "bl_orders_currency", status: "current" }],
    };
    const structuredBefore = JSON.stringify(structuredContent);

    const attached = attachCanonicalRecallProofFields(structuredContent, {
      livingBlocks,
      explanation: { clarificationNeeded },
    });

    expect(attached).not.toBe(structuredContent);
    expect(attached.status).toBe("ok");
    expect(attached.clarification_needed).toEqual(clarificationNeeded);
    expect(attached.living_blocks).toEqual(livingBlocks);
    expect(JSON.stringify(structuredContent)).toBe(structuredBefore);
  });
});

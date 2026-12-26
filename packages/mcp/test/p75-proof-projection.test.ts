import { describe, expect, test } from "bun:test";

import {
  P75_MCP_PROOF_SCHEMA,
  attachCanonicalRecallProofFields,
  validateCanonicalQuoteObjects,
  validateCanonicalScopeIdStrict,
} from "../src/p75-proof-projection.ts";

describe("p75 MCP proof projection contract", () => {
  test("exports the canonical schema constant", () => {
    expect(P75_MCP_PROOF_SCHEMA).toBe("cortex/p75-mcp-proof@1");
  });

  describe("validateCanonicalScopeIdStrict", () => {
    test.each([undefined, null, 42, {}, ""])(
      "rejects empty scope value %p",
      (value) => {
        const result = validateCanonicalScopeIdStrict(value);
        expect(result.ok).toBe(false);
        expect(result.code).toBe("empty_scope");
        expect(typeof result.scopeId).toBe("string");
      },
    );

    test("rejects whitespace-only scope id as empty", () => {
      const result = validateCanonicalScopeIdStrict("   ");
      expect(result.ok).toBe(false);
      expect(result.code).toBe("empty_scope");
    });

    test("accepts wildcard only when allowWildcard is true", () => {
      const rejected = validateCanonicalScopeIdStrict("*");
      expect(rejected.ok).toBe(false);
      expect(rejected.code).toBe("invalid_scope_prefix");

      const explicitFalse = validateCanonicalScopeIdStrict("*", {
        allowWildcard: false,
      });
      expect(explicitFalse.ok).toBe(false);
      expect(explicitFalse.code).toBe("invalid_scope_prefix");

      const allowed = validateCanonicalScopeIdStrict("*", {
        allowWildcard: true,
      });
      expect(allowed).toEqual({ ok: true, scopeId: "*" });
    });

    test("accepts canonical sc_ and scope: ids", () => {
      expect(validateCanonicalScopeIdStrict("sc_abcd1234")).toEqual({
        ok: true,
        scopeId: "sc_abcd1234",
      });
      expect(
        validateCanonicalScopeIdStrict("sc_" + "A1".repeat(16)),
      ).toEqual({ ok: true, scopeId: "sc_" + "A1".repeat(16) });
      expect(validateCanonicalScopeIdStrict("scope:team:orders")).toEqual({
        ok: true,
        scopeId: "scope:team:orders",
      });
      expect(validateCanonicalScopeIdStrict("scope:orders_2-0")).toEqual({
        ok: true,
        scopeId: "scope:orders_2-0",
      });
    });

    test.each([
      "team:orders",
      "private",
      "sc_short",
      "sc_" + "a".repeat(33),
      "scope",
      " scope:orders",
      "scope:orders ",
      "SCOPE:orders",
      "sc_abcd1234 ",
    ])("rejects non-canonical scope id %p", (scopeId) => {
      const result = validateCanonicalScopeIdStrict(scopeId);
      expect(result.ok).toBe(false);
      expect(result.code).toBe("invalid_scope_prefix");
      expect(result.scopeId).toBe(scopeId);
    });
  });

  describe("validateCanonicalQuoteObjects", () => {
    test("accepts undefined, empty and valid object arrays", () => {
      expect(validateCanonicalQuoteObjects(undefined)).toEqual({ ok: true });
      expect(validateCanonicalQuoteObjects([])).toEqual({ ok: true });
      expect(
        validateCanonicalQuoteObjects([
          { evidence_id: "ev_01", quote: "exact words" },
          { evidence_id: "ev_02", quote: "more exact words", verified: true },
        ]),
      ).toEqual({ ok: true });
    });

    test("rejects bare strings", () => {
      expect(validateCanonicalQuoteObjects("a bare quote")).toMatchObject({
        ok: false,
        code: "bare_string_quote_rejected",
      });
      expect(
        validateCanonicalQuoteObjects(["a bare quote"]),
      ).toMatchObject({
        ok: false,
        code: "bare_string_quote_rejected",
      });
    });

    test("rejects missing or blank evidence_id", () => {
      expect(validateCanonicalQuoteObjects([{ quote: "some words" }])).toMatchObject(
        { ok: false, code: "missing_evidence_id" },
      );
      expect(
        validateCanonicalQuoteObjects([{ evidence_id: "", quote: "some words" }]),
      ).toMatchObject({ ok: false, code: "missing_evidence_id" });
      expect(
        validateCanonicalQuoteObjects([
          { evidence_id: "   ", quote: "some words" },
        ]),
      ).toMatchObject({ ok: false, code: "missing_evidence_id" });
      expect(
        validateCanonicalQuoteObjects([
          { evidence_id: 7, quote: "some words" },
        ]),
      ).toMatchObject({ ok: false, code: "missing_evidence_id" });
    });

    test("rejects empty or whitespace quote", () => {
      expect(
        validateCanonicalQuoteObjects([{ evidence_id: "ev_01" }]),
      ).toMatchObject({ ok: false, code: "empty_quote" });
      expect(
        validateCanonicalQuoteObjects([{ evidence_id: "ev_01", quote: "" }]),
      ).toMatchObject({ ok: false, code: "empty_quote" });
      expect(
        validateCanonicalQuoteObjects([
          { evidence_id: "ev_01", quote: " \t\n " },
        ]),
      ).toMatchObject({ ok: false, code: "empty_quote" });
    });
  });

  describe("attachCanonicalRecallProofFields", () => {
    test("returns a new object without mutating input and preserves existing fields", () => {
      const structured = { schema: P75_MCP_PROOF_SCHEMA, status: "ok" };
      const response = {
        clarificationNeeded: { question: "which team?" },
        livingBlocks: { blocks: [{ id: "bl_1" }] },
      };

      const result = attachCanonicalRecallProofFields(structured, response);

      expect(result).not.toBe(structured);
      expect(result).toEqual({
        schema: P75_MCP_PROOF_SCHEMA,
        status: "ok",
        clarification_needed: { question: "which team?" },
        living_blocks: { blocks: [{ id: "bl_1" }] },
      });
      expect(structured).toEqual({ schema: P75_MCP_PROOF_SCHEMA, status: "ok" });
      expect(response).toEqual({
        clarificationNeeded: { question: "which team?" },
        livingBlocks: { blocks: [{ id: "bl_1" }] },
      });
    });

    test("falls back to explanation.clarificationNeeded", () => {
      const structured = { items: [] };
      const result = attachCanonicalRecallProofFields(structured, {
        explanation: { clarificationNeeded: { question: "scope?" } },
      });
      expect(result).toEqual({
        items: [],
        clarification_needed: { question: "scope?" },
      });
    });

    test("prefers top-level clarificationNeeded over explanation", () => {
      const result = attachCanonicalRecallProofFields(
        {},
        {
          clarificationNeeded: { question: "top" },
          explanation: { clarificationNeeded: { question: "nested" } },
        },
      );
      expect(result.clarification_needed).toEqual({ question: "top" });
    });

    test("omits fields that are not defined", () => {
      const result = attachCanonicalRecallProofFields({ status: "ok" }, {});
      expect(result).toEqual({ status: "ok" });
      expect(Object.prototype.hasOwnProperty.call(result, "clarification_needed")).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(result, "living_blocks")).toBe(false);

      const onlyBlocks = attachCanonicalRecallProofFields(
        {},
        { livingBlocks: null },
      );
      expect(onlyBlocks).toEqual({ living_blocks: null });
      expect(
        Object.prototype.hasOwnProperty.call(onlyBlocks, "clarification_needed"),
      ).toBe(false);
    });
  });
});

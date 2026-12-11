/**
 * Wave 36 slice 36-3 (L3) — the zero-LLM deterministic value-claim pre-pass.
 *
 * The proofs are pure (no engine, no clock, no network):
 *
 *  1. **Four high-precision families.** A sentence that names a known entity and
 *     carries a full/month date (`YYYY-MM-DD`, `DD Month YYYY`,
 *     `Month DD, YYYY`, `DD. Monat YYYY`), a percentage, a quantity with a unit
 *     or a technical code (`ISO-27001`, `CVE-2024-1234`) becomes one claim.
 *  2. **Verbatim by construction.** Every `quote` is the sentence span the
 *     splitter returned, so `content.includes(claim.quote)` always holds — the
 *     same rule `WriteGateway` enforces for a model quote.
 *  3. **No bare-year false positives.** `In 2024 the company grew` carries no
 *     structured value and yields nothing.
 *  4. **Deterministic and bounded.** Deduplicate by claim key, cap at six
 *     claims per chunk (or the caller's cap) in sentence order, and the same
 *     input always yields the same output.
 */

import { describe, expect, test } from "bun:test";

import {
  DETERMINISTIC_VALUE_CLAIM_MAX,
  extractDeterministicValueClaims,
} from "../src/value-claims.ts";

const ENTITY = "Meridian Vault";

function claimsOf(content: string, entities: string[] = [ENTITY], maxClaims?: number) {
  return extractDeterministicValueClaims({
    content,
    entities: entities.map((name) => ({ name })),
    ...(maxClaims !== undefined ? { maxClaims } : {}),
  });
}

describe("Wave 36 L3 — deterministic value-claim extraction", () => {
  test("emits one case-insensitive rejected/insert-free claim per structured value", () => {
    const content = [
      "Meridian Vault was certified on 2024-03-01 by the auditors.",
      "The Meridian Vault latency budget is 55 % of the envelope.",
      "Meridian Vault stores 1.4 nm of coating per layer.",
      "Meridian Vault complies with ISO-27001 for the whole platform.",
      "Meridian Vault reported growth in 2024 without any other figure.",
    ].join(" ");

    const claims = claimsOf(content);
    expect(claims.map((claim) => claim.claimKey)).toEqual([
      "meridian_vault#date_2024_03_01",
      "meridian_vault#percentage_55",
      "meridian_vault#quantity_1_4_nm",
      "meridian_vault#code_iso_27001",
    ]);
    for (const claim of claims) {
      expect(claim.kind).toBe("fact");
      expect(claim.subjectName).toBe(ENTITY);
      expect(claim.attribute).toBe(claim.claimKey.slice(claim.claimKey.indexOf("#") + 1));
    }
  });

  test("recognises the month-name date spellings, including German", () => {
    const content = [
      "Meridian Vault shipped on 5 March 2024 after the review.",
      "Meridian Vault signed the lease on March 7, 2024 in Frankfurt.",
      "Die Meridian Vault Zertifizierung erfolgte am 5. März 2024.",
    ].join(" ");

    const claims = claimsOf(content);
    expect(claims).toHaveLength(3);
    expect(claims[0]?.claimKey).toBe("meridian_vault#date_5_march_2024");
    expect(claims[1]?.claimKey).toBe("meridian_vault#date_march_7_2024");
    expect(claims[2]?.claimKey).toBe("meridian_vault#date_5_märz_2024");
  });

  test("every quote is a verbatim substring of the content", () => {
    const content = [
      "Meridian Vault was certified on 2024-03-01 by the auditors.",
      "The Meridian Vault acquisition price was 12 million EUR in the ledger.",
      "Meridian Vault raised throughput to 240 GB per node.",
    ].join("\n");
    const claims = claimsOf(content);
    expect(claims.length).toBeGreaterThan(0);
    for (const claim of claims) {
      expect(content.includes(claim.quote)).toBe(true);
      expect(content.includes(claim.content)).toBe(true);
      expect(claim.quote).toBe(claim.content);
    }
  });

  test("ignores a bare four-digit year and sentences with no entity", () => {
    expect(claimsOf("Meridian Vault grew in 2024 and hired more people.")).toEqual([]);
    expect(claimsOf("The audit on 2024-03-01 passed without findings.")).toEqual([]);
    // A different entity than the one offered is never bound.
    expect(claimsOf("Atlantic Bank was certified on 2024-03-01.")).toEqual([]);
  });

  test("matches entity surfaces on word boundaries, never inside a word", () => {
    const claims = claimsOf("Article 12 was amended on 2024-03-01.", ["Art"]);
    expect(claims).toEqual([]);
  });

  test("deduplicates an identical fact stated twice", () => {
    const sentence = "Meridian Vault was certified on 2024-03-01 by the auditors.";
    const claims = claimsOf(`${sentence} ${sentence}`);
    expect(claims).toHaveLength(1);
  });

  test("caps at six claims per chunk and honours a caller cap", () => {
    const sentences = Array.from(
      { length: 9 },
      (_, index) => `Meridian Vault recorded milestone 20${String(index + 10)}-0${(index % 9) + 1}-01.`,
    );
    expect(claimsOf(sentences.join(" ")).length).toBe(DETERMINISTIC_VALUE_CLAIM_MAX);
    expect(claimsOf(sentences.join(" "), [ENTITY], 3).length).toBe(3);
    expect(claimsOf(sentences.join(" "), [ENTITY], 0).length).toBe(0);
  });

  test("is pure and deterministic", () => {
    const content = "Meridian Vault was certified on 2024-03-01 by the auditors.";
    const first = claimsOf(content);
    const second = claimsOf(content);
    expect(first).toEqual(second);
    // The input object is never mutated.
    const entities = [{ name: ENTITY }];
    extractDeterministicValueClaims({ content, entities });
    expect(entities).toEqual([{ name: ENTITY }]);
    // Degenerate inputs are safe.
    expect(extractDeterministicValueClaims({ content: "", entities })).toEqual([]);
    expect(extractDeterministicValueClaims({ content: "text", entities: [] })).toEqual([]);
  });
});

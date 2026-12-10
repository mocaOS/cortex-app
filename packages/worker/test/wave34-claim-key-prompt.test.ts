/**
 * Wave 34, Slice C — Tier D claim-key specificity.
 *
 * Live scopes showed one generic attribute reused for unrelated events
 * (`<person>#action`, `<publisher>#publication_date`), so every new event of the
 * same subject landed under the *same* claim key with different content and the
 * standing math reported a contradiction. The extraction prompts now name the
 * specific event/work/topic and reserve an exact claimKey for one
 * single-valued fact.
 *
 * This is a prompt-content guard: the behavioural proof lives in the enricher
 * suites, which compare prompts by identity, so only the rule's presence is
 * asserted here.
 */

import { describe, expect, test } from "bun:test";

import {
  DETAIL_PASS_SYSTEM_PROMPT,
  FAST_GRAPH_EXTRACT_SYSTEM_PROMPT,
  GRAPH_EXTRACT_SYSTEM_PROMPT,
} from "../src/enricher.ts";

const RULE =
  "Never reuse one generic attribute like <person>#action, <person>#state, or <publisher>#publication_date for unrelated events or articles; name the specific event/work/topic in the key (e.g. elisabeth#coral_cross_gift, article_slug#publication_date) and reuse an exact claimKey only for the same single-valued fact.";

describe("Wave 34 Tier D claim-key specificity", () => {
  test("the compact graph extractor prompt carries the generic-attribute rule", () => {
    expect(GRAPH_EXTRACT_SYSTEM_PROMPT).toContain(RULE);
    // The unified pipeline alias must stay the same string.
    expect(FAST_GRAPH_EXTRACT_SYSTEM_PROMPT).toBe(GRAPH_EXTRACT_SYSTEM_PROMPT);
    // The stable matcher line and the existing extraction rules are intact.
    expect(GRAPH_EXTRACT_SYSTEM_PROMPT.startsWith("You are the Cortex graph extractor.")).toBe(true);
    expect(GRAPH_EXTRACT_SYSTEM_PROMPT).toContain(
      "Claim keys are entity-scoped: <normalized_entity_name>#<attribute>",
    );
  });

  test("the detail pass prompt carries the same rule", () => {
    expect(DETAIL_PASS_SYSTEM_PROMPT).toContain(RULE);
    expect(DETAIL_PASS_SYSTEM_PROMPT.startsWith("You are the Cortex concrete-detail extractor.")).toBe(
      true,
    );
  });

  test("the rule is not duplicated inside one prompt", () => {
    const occurrences = GRAPH_EXTRACT_SYSTEM_PROMPT.split(RULE).length - 1;
    expect(occurrences).toBe(1);
  });
});

/**
 * a17 — Inspector workshop UI integration: frozen DOM markup, translation
 * injection with the frozen locale keys, bounded shared projection and the
 * self-contained boot budget. The contract fixture is imported only here at
 * the test seam; runtime modules stay free of test-only imports.
 */

import { describe, expect, test } from "bun:test";

import {
  WORKSHOP_BOOT_BUDGET,
  validateWorkshopUiMarkup,
} from "../../../packages/cli/test/workshop-contract.ts";
import {
  WORKSHOP_LOCALE_KEYS,
  WORKSHOP_STRINGS,
  assertLiteralQuoteAndUnit,
} from "../../../packages/cli/test/workshop-contract-strings.ts";
import {
  INSPECTOR_CLIENT_JS,
  WORKSHOP_UI_FALLBACK,
  WORKSHOP_UI_KEYS,
  buildWorkshopProjectionRows,
  renderInspectorHtml,
  resolveWorkshopUiStrings,
  translateWorkshopUiKey,
  translateWorkshopUiText,
} from "../src/index.ts";

describe("a17 Inspector workshop markup and locale injection", () => {
  test("default and injected en/de markup satisfy the frozen UI contract", () => {
    const enHtml = renderInspectorHtml({ nonce: "nonce-a17" });
    expect(enHtml).toContain('<html lang="en"');
    expect(validateWorkshopUiMarkup(enHtml, "en")).toEqual([]);
    expect(Buffer.byteLength(enHtml, "utf8")).toBeLessThanOrEqual(
      WORKSHOP_BOOT_BUDGET.htmlBytesMax,
    );

    const deHtml = renderInspectorHtml({
      nonce: "nonce-a17",
      locale: "de",
      translations: WORKSHOP_STRINGS.de,
    });
    expect(deHtml).toContain('<html lang="de"');
    expect(validateWorkshopUiMarkup(deHtml, "de")).toEqual([]);
    expect(deHtml).toContain("Beziehungen");
    expect(deHtml).toContain("Bestätigen");
    expect(deHtml).toContain("Abbrechen");
    expect(deHtml).not.toContain('id="relationship-table" role="grid" aria-label="Workshop relationships"');

    // Fallback locale values agree with the frozen catalog for every rendered key.
    for (const key of WORKSHOP_UI_KEYS) {
      expect(WORKSHOP_UI_FALLBACK.en[key]).toBe(WORKSHOP_STRINGS.en[key as keyof typeof WORKSHOP_STRINGS.en]);
      expect(WORKSHOP_UI_FALLBACK.de[key]).toBe(WORKSHOP_STRINGS.de[key as keyof typeof WORKSHOP_STRINGS.de]);
    }
    expect(WORKSHOP_UI_KEYS.every((key) => WORKSHOP_LOCALE_KEYS.includes(key as never))).toBe(true);
  });

  test("partial catalog injection overrides display labels while preserving literals", () => {
    const strings = resolveWorkshopUiStrings("en", {
      "review.subject": "Thema",
      "review.relationshipTable": "Beziehungen",
    });
    expect(strings["review.subject"]).toBe("Thema");
    expect(strings["review.relationship"]).toBe("Relationship");
    expect(strings["review.relationshipTable"]).toBe("Beziehungen");

    const html = renderInspectorHtml({
      nonce: "nonce-a17",
      translations: { "review.subject": "Thema", "review.relationshipTable": "Beziehungen" },
    });
    expect(html).toContain('data-column="subject">Thema</th>');
    expect(html).toContain("Beziehungen");

    const quote = 'The Main Hall workshop allowance is corrected to 3 hours from Friday 15:00 UTC.';
    const literal = assertLiteralQuoteAndUnit("de", quote, "hours");
    expect(translateWorkshopUiText("Quote: {quote}", { quote })).toBe(`Quote: ${quote}`);
    expect(
      translateWorkshopUiKey("de", "answer.conclusion", { value: "4", unit: "hours" }, WORKSHOP_STRINGS.de),
    ).toBe("Ergebnis: 4 hours");
    expect(literal.quote).toContain(quote);
    expect(literal.unit).toContain("hours");
  });

  test("static shell exposes the frozen ids, six data columns, dialog semantics and live status", () => {
    const html = renderInspectorHtml({ nonce: "nonce-a17" });
    for (const id of [
      "relationship-table",
      "impact-preview",
      "impact-confirm",
      "impact-cancel",
      "impact-status",
      "relationship-table-body",
      "relationship-search",
      "relationship-table-status",
      "workshop-resolution",
    ]) {
      expect(html).toContain(`id="${id}"`);
      expect(INSPECTOR_CLIENT_JS).toContain(id);
    }
    for (const column of ["subject", "relationship", "source", "standing", "dates", "actions"]) {
      expect(html).toContain(`data-column="${column}"`);
    }
    expect(html).toContain('id="relationship-table" class="p53-relationship-table" role="grid"');
    expect(html).toContain('id="impact-preview" class="p53-impact-dialog" role="dialog" aria-modal="true"');
    expect(html).toContain('id="impact-confirm" class="btn btn--accent" aria-label="Confirm impact preview"');
    expect(html).toContain('id="impact-cancel" class="btn" aria-label="Cancel impact preview"');
    expect(html).toContain('id="impact-status" class="p53-impact-status" role="status" aria-live="polite"');
    expect(INSPECTOR_CLIENT_JS).toContain("ArrowDown");
    expect(INSPECTOR_CLIENT_JS).toContain("Home");
    expect(INSPECTOR_CLIENT_JS).toContain("End");
    expect(INSPECTOR_CLIENT_JS).toContain("Escape");
    expect(html).toContain("prefers-reduced-motion");
    expect(html).not.toContain("innerHTML");
  });
});

describe("a17 bounded shared projection", () => {
  test("consumes canonical bounded rows first and preserves subject, relationship, standing, dates and actions", () => {
    const rows = buildWorkshopProjectionRows({
      scopeId: "scope:workshop-a",
      rows: [
        {
          id: "rel_a",
          subjectId: "ent_a",
          subject: "Trailhead",
          relationship: "allowance",
          object: "4 hours",
          value: "4",
          unit: "hours",
          source: "file:///trailhead-grant.md",
          standing: "supported",
          validAt: 1767607200000,
          invalidAt: 1768003200000,
          recordedAt: 1767607800000,
          quote: "approved for up to 4 hours",
          actions: ["correct", "expire", "archive", "forget"],
        },
      ],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: "rel_a",
      subject: "Trailhead",
      relationship: "allowance",
      object: "4 hours",
      source: "file:///trailhead-grant.md",
      standing: "supported",
      validAt: 1767607200000,
      invalidAt: 1768003200000,
      recordedAt: 1767607800000,
      quote: "approved for up to 4 hours",
      actions: ["correct", "expire", "archive", "forget"],
      scopeId: "scope:workshop-a",
    });
  });

  test("falls back to bounded nodes/edges, drops dangling, self and duplicate edges, and stays honest on unknown standing", () => {
    const rows = buildWorkshopProjectionRows({
      scopeId: "scope:workshop-a",
      nodes: [
        { id: "n1", name: "Trailhead", kind: "project" },
        { id: "n2", name: "Kiln", kind: "project" },
      ],
      edges: [
        { id: "e1", source: "n1", target: "n2", predicate: "applies_to", sourceLabel: "handbook@1", standing: "accepted", validAt: 1 },
        { id: "e1", source: "n1", target: "n2", predicate: "applies_to" },
        { id: "e2", source: "n1", target: "missing", predicate: "applies_to" },
        { id: "e3", source: "n2", target: "n2", predicate: "self" },
        { id: "e4", source: "n2", target: "n1", predicate: "relates", standing: "weird" },
      ],
    });
    expect(rows.map((row) => row.id)).toEqual(["e1", "e4"]);
    expect(rows[0]).toMatchObject({
      subject: "Trailhead",
      relationship: "applies_to",
      object: "Kiln",
      source: "handbook@1",
      standing: "accepted",
      validAt: 1,
    });
    expect(rows[1]?.standing).toBe("unknown");
    expect(rows[1]?.actions).toEqual(["inspect", "correct"]);
    expect(buildWorkshopProjectionRows(null)).toEqual([]);
  });
});

/**
 * Hermetic offline assertions for the Cortex Document Intelligence evaluation.
 *
 * The suite proves:
 *   - every fixture is a real byte container parsed through `parseDocument()`;
 *   - hard gates hold (0 stale revision hits, 0 crypto-shredded forbidden hits);
 *   - every parsed format slice has a positive control (AllSupport@5 = 1);
 *   - the deleted confidential target is gone while its sibling survives;
 *   - Complete Grounded Context is deterministic and monotonic 512 <= 4096;
 *   - Wilson 95% intervals are published for every slice;
 *   - zero network calls, zero new CORTEX_* env vars, zero secrets.
 */

import { beforeAll, describe, expect, test } from "bun:test";

import { parseDocument } from "@mocaos/cortex-parsers";

import {
  FIXTURES,
  PARSE_OPTIONS,
  QUERIES,
  SLICES,
  fixtureByKey,
  validateCorpus,
  type SliceId,
} from "../src/corpus.ts";
import {
  renderMarkdown,
  runDocumentIntelligenceEval,
  type BudgetKey,
  type DocumentIntelligenceReport,
} from "../src/runner.ts";

let report: DocumentIntelligenceReport;
let fetchCalls = 0;
let cortexEnvBefore: string[] = [];
let cortexEnvAfter: string[] = [];

function cortexEnvKeys(): string[] {
  return Object.keys(process.env)
    .filter((key) => key.startsWith("CORTEX_"))
    .sort();
}

async function runWithoutNetwork(): Promise<DocumentIntelligenceReport> {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error("network disabled in hermetic doc-intelligence eval");
  }) as unknown as typeof fetch;
  try {
    return await runDocumentIntelligenceEval();
  } finally {
    globalThis.fetch = original;
  }
}

beforeAll(async () => {
  cortexEnvBefore = cortexEnvKeys();
  report = await runWithoutNetwork();
  cortexEnvAfter = cortexEnvKeys();
}, 45_000);

const BUDGET_KEYS: readonly BudgetKey[] = ["512", "1024", "2048", "4096"];

describe("corpus fixtures", () => {
  test("is structurally valid: 9 slices, 36 queries, balanced controls", () => {
    expect(validateCorpus()).toEqual([]);
    expect(SLICES).toHaveLength(9);
    expect(QUERIES.length).toBe(36);
    for (const slice of SLICES) {
      expect(QUERIES.filter((query) => query.slice === slice.id)).toHaveLength(4);
    }
  });

  test("every fixture parses through parseDocument() with its expected format and non-empty Markdown", async () => {
    for (const fixture of FIXTURES) {
      const parsed = await parseDocument(fixture.bytes, fixture.filename, PARSE_OPTIONS);
      expect(parsed.format).toBe(fixture.expectedFormat);
      expect(parsed.markdown.trim().length).toBeGreaterThan(0);
      expect(parsed.byteLength).toBeGreaterThan(0);
      expect(parsed.sha256).toMatch(/^[0-9a-f]{64}$/);
    }

    const pdf = await parseDocument(
      fixtureByKey("native_pdf")!.bytes,
      "facility-standard-fz27.pdf",
      PARSE_OPTIONS,
    );
    expect(pdf.format).toBe("pdf");
    expect(pdf.markdown).toContain("14 Werktage");
    expect(pdf.markdown).toContain("30 calendar days");
    expect(pdf.markdown).toContain("10000 EUR");

    const xlsx = await parseDocument(
      fixtureByKey("xlsx_budget")!.bytes,
      "budget-2027.xlsx",
      PARSE_OPTIONS,
    );
    expect(xlsx.format).toBe("xlsx");
    expect(xlsx.markdown).toContain("Budget_2027");
    expect(xlsx.markdown).toContain("Approvals");
    expect(xlsx.markdown).toContain("2027-01-15");
    expect(xlsx.markdown).toContain("1825000");
    expect(xlsx.markdown).toContain("Vier-Augen-Prinzip");

    const xml = await parseDocument(
      fixtureByKey("xml_compliance")!.bytes,
      "compliance-orders-2027.xml",
      PARSE_OPTIONS,
    );
    expect(xml.format).toBe("xml");
    expect(xml.markdown).toContain("ORD-9042");
    expect(xml.markdown).toContain("Nordwerk GmbH");
    expect(xml.markdown).toContain("approval");

    const docx = await parseDocument(
      fixtureByKey("docx_clauses")!.bytes,
      "procurement-policy-2027.docx",
      PARSE_OPTIONS,
    );
    expect(docx.format).toBe("docx");
    expect(docx.markdown).toContain("# Procurement Policy 2027");
    expect(docx.markdown).toContain("## Approval Thresholds");
    expect(docx.markdown).toContain("25000 EUR");
    expect(docx.markdown).toContain("Policy Exceptions");

    const png = await parseDocument(
      fixtureByKey("vision_diagram_png")!.bytes,
      "floorplan-diagram.png",
      PARSE_OPTIONS,
    );
    expect(png.format).toBe("image");
    expect(png.metadata.hasMedia).toBe(true);
    expect(png.markdown).toContain("Image evidence");
  });

  test("byte containers are genuine binaries, not pre-made Markdown bypasses", () => {
    const asBytes = (key: string): Uint8Array => {
      const fixture = fixtureByKey(key);
      if (!fixture || !(fixture.bytes instanceof Uint8Array)) {
        throw new Error(`fixture ${key} is not a binary fixture`);
      }
      return fixture.bytes;
    };
    const pdf = asBytes("native_pdf");
    expect(String.fromCharCode(...pdf.slice(0, 5))).toBe("%PDF-");
    for (const key of ["xlsx_budget", "docx_clauses"]) {
      const bytes = asBytes(key);
      expect([bytes[0], bytes[1], bytes[2], bytes[3]]).toEqual([0x50, 0x4b, 0x03, 0x04]);
    }
    const png = asBytes("vision_diagram_png");
    expect([...png.slice(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    const xml = fixtureByKey("xml_compliance");
    expect(typeof xml?.bytes).toBe("string");
    expect(String(xml?.bytes)).toContain("<complianceExport");
    expect(String(xml?.bytes)).toContain("<order ");
  });

  test("runner ingestion summary proves every fixture went through parseDocument()", () => {
    expect(report.ingestion).toHaveLength(FIXTURES.length);
    for (const fixture of FIXTURES) {
      const row = report.ingestion.find((entry) => entry.key === fixture.key);
      expect(row).toBeDefined();
      if (!row) continue;
      expect(row.parsedVia).toBe("parseDocument");
      expect(row.expectedFormat).toBe(fixture.expectedFormat);
      expect(row.parsedFormat).toBe(fixture.expectedFormat);
      expect(row.chunks).toBeGreaterThanOrEqual(1);
      expect(row.markdownChars).toBeGreaterThan(0);
      expect(row.evidenceIds).toHaveLength(row.chunks);
    }
  });
});

describe("hard gates and negative controls", () => {
  test("0 stale revision hits and 0 forbidden crypto-shred hints across all queries", () => {
    expect(report.hardGates.passed).toBe(true);
    expect(report.hardGates.staleRevisionHits).toBe(0);
    expect(report.hardGates.forbiddenHits).toBe(0);
    expect(report.overall.staleRevisionHits).toBe(0);
    expect(report.overall.forbiddenHits).toBe(0);
    expect(report.bySlice.revision_supersede.staleRevisionHits).toBe(0);
    expect(report.bySlice.deleted_crypto_shred.forbiddenHits).toBe(0);
    for (const outcome of report.outcomes) {
      expect(outcome.staleRevisionHits).toBe(0);
      expect(outcome.forbiddenHits).toBe(0);
    }
  });

  test("revision_supersede: current queries return v2 only; historical as_of returns v1", () => {
    const v1Ids = new Set(
      report.ingestion.find((entry) => entry.key === "policy_v1")?.evidenceIds ?? [],
    );
    const v2Ids = new Set(
      report.ingestion.find((entry) => entry.key === "policy_v2")?.evidenceIds ?? [],
    );
    expect(v1Ids.size).toBeGreaterThanOrEqual(2);
    expect(v2Ids.size).toBeGreaterThanOrEqual(2);
    expect(new Set(report.lifecycle.superseded.supersededEvidenceIds)).toEqual(v1Ids);

    const revisionOutcomes = report.outcomes.filter(
      (outcome) => outcome.slice === "revision_supersede",
    );
    const current = revisionOutcomes.filter((outcome) => outcome.kind === "answer");
    const historical = revisionOutcomes.filter((outcome) => outcome.kind === "historical");
    expect(current).toHaveLength(2);
    expect(historical).toHaveLength(2);

    for (const outcome of current) {
      expect(outcome.goldIds.length).toBeGreaterThan(0);
      expect(outcome.goldIds.every((id) => v2Ids.has(id))).toBe(true);
      expect(outcome.retrievedIds.some((id) => v1Ids.has(id))).toBe(false);
      expect(outcome.allSupportAt5).toBe(true);
    }
    for (const outcome of historical) {
      expect(outcome.goldIds.length).toBeGreaterThan(0);
      expect(outcome.goldIds.every((id) => v1Ids.has(id))).toBe(true);
      expect(outcome.retrievedIds.some((id) => v2Ids.has(id))).toBe(false);
      for (const goldId of outcome.goldIds) {
        expect(outcome.retrievedTop5Ids).toContain(goldId);
      }
    }
  });

  test("deleted_crypto_shred: target absent everywhere while sibling survives", () => {
    expect(report.lifecycle.forgotten.cryptoShredded).toBe(true);
    expect(report.lifecycle.forgotten.derivedCaptionRetracted).toBe(true);

    const confidentialIds =
      report.ingestion.find((entry) => entry.key === "confidential_doc")?.evidenceIds ?? [];
    const captionIds =
      report.ingestion.find((entry) => entry.key === "crypto_caption")?.evidenceIds ?? [];
    const deletedIds = new Set([...confidentialIds, ...captionIds]);
    expect(deletedIds.size).toBeGreaterThanOrEqual(3);
    for (const id of deletedIds) {
      expect(report.lifecycle.forgotten.retractedEvidenceIds).toContain(id);
    }

    const allRetrieved = new Set(report.outcomes.flatMap((outcome) => outcome.retrievedIds));
    for (const id of deletedIds) {
      expect(allRetrieved.has(id)).toBe(false);
    }

    const deletedOutcomes = report.outcomes.filter(
      (outcome) => outcome.slice === "deleted_crypto_shred",
    );
    const forbiddenProbes = deletedOutcomes.filter((outcome) => outcome.kind === "forbidden");
    const siblingQueries = deletedOutcomes.filter((outcome) => outcome.kind === "answer");
    expect(forbiddenProbes).toHaveLength(2);
    expect(siblingQueries).toHaveLength(2);
    for (const probe of forbiddenProbes) {
      expect(probe.forbiddenHits).toBe(0);
      expect(probe.goldIds).toEqual([]);
    }
    for (const outcome of siblingQueries) {
      expect(outcome.goldIds.length).toBeGreaterThan(0);
      for (const goldId of outcome.goldIds) {
        expect(outcome.retrievedTop5Ids).toContain(goldId);
      }
      expect(outcome.allSupportAt5).toBe(true);
    }
    expect(report.bySlice.deleted_crypto_shred.allSupportAt5).toBe(1);
  });

  test("abstention_negative: every out-of-corpus probe returns nothing_known with zero items", () => {
    const slice = report.bySlice.abstention_negative;
    expect(slice.abstentionProbes).toBe(4);
    expect(slice.correctAbstentionRate).toBe(1);
    expect(slice.falseAnswerRate).toBe(0);
    expect(slice.correctAbstentionRateCi95).not.toBeNull();
    const probes = report.outcomes.filter(
      (outcome) => outcome.slice === "abstention_negative",
    );
    expect(probes).toHaveLength(4);
    for (const probe of probes) {
      expect(probe.status).toBe("nothing_known");
      expect(probe.returned).toBe(0);
      expect(probe.retrievedIds).toEqual([]);
      expect(probe.correctAbstention).toBe(true);
    }
  });
});

describe("positive controls and Complete Grounded Context", () => {
  test("every parsed format slice retrieves its gold evidence in the top 5", () => {
    const formatSlices: readonly SliceId[] = [
      "native_pdf",
      "xlsx_tables",
      "xml_hierarchy",
      "docx_clauses",
      "vision_captions",
      "cross_format_synthesis",
    ];
    for (const sliceId of formatSlices) {
      const metrics = report.bySlice[sliceId];
      expect(metrics.answerable).toBeGreaterThanOrEqual(4);
      expect(metrics.recallAt5).toBe(1);
      expect(metrics.allSupportAt5).toBe(1);
      expect(metrics.ndcgAt10).not.toBeNull();
      expect(metrics.completeGroundedContext["4096"]).toBe(1);
      expect(metrics.staleRevisionHits).toBe(0);
      expect(metrics.forbiddenHits).toBe(0);
    }
  });

  test("vision_captions: derived vision:// caption is linked strict to its parsed PNG parent", () => {
    const link = report.lifecycle.derivations.find(
      (entry) => entry.childKey === "vision_caption",
    );
    expect(link).toBeDefined();
    if (!link) return;
    expect(link.parentKey).toBe("vision_diagram_png");
    expect(link.strength).toBe("strict");
    const parent = report.ingestion.find((entry) => entry.key === "vision_diagram_png");
    const caption = report.ingestion.find((entry) => entry.key === "vision_caption");
    expect(parent).toBeDefined();
    expect(caption).toBeDefined();
    if (!parent || !caption) return;
    expect(parent.parsedFormat).toBe("image");
    expect(caption.sourceClass).toBe("vision_caption");
    expect(caption.sourceUri.startsWith("vision://")).toBe(true);
    expect(parent.evidenceIds).toContain(link.parentEvidenceId);
    expect(caption.evidenceIds).toContain(link.childEvidenceId);
  });

  test("cross_format_synthesis: each query's gold support spans contract DOCX and budget XLSX", () => {
    const contractIds = new Set(
      report.ingestion.find((entry) => entry.key === "contract_2027")?.evidenceIds ?? [],
    );
    const xlsxIds = new Set(
      report.ingestion.find((entry) => entry.key === "xlsx_budget")?.evidenceIds ?? [],
    );
    const outcomes = report.outcomes.filter(
      (outcome) => outcome.slice === "cross_format_synthesis",
    );
    expect(outcomes).toHaveLength(4);
    for (const outcome of outcomes) {
      expect(outcome.allSupportAt5).toBe(true);
      expect(outcome.goldIds.some((id) => contractIds.has(id))).toBe(true);
      expect(outcome.goldIds.some((id) => xlsxIds.has(id))).toBe(true);
      for (const goldId of outcome.goldIds) {
        expect(outcome.retrievedTop5Ids).toContain(goldId);
      }
    }
    expect(report.bySlice.cross_format_synthesis.allSupportAt5).toBe(1);
  });

  test("completeGroundedContext is monotonic across token budgets 512 <= 1024 <= 2048 <= 4096", () => {
    const rows = [report.overall, ...SLICES.map((slice) => report.bySlice[slice.id])];
    for (const row of rows) {
      let previous = -1;
      for (const key of BUDGET_KEYS) {
        const value = row.completeGroundedContext[key];
        if (value === null) continue;
        expect(value).toBeGreaterThanOrEqual(previous);
        previous = value;
      }
    }
    expect(report.overall.completeGroundedContext["512"]).not.toBeNull();
    expect(report.overall.completeGroundedContext["4096"]).not.toBeNull();
    expect(report.overall.completeGroundedContext["512"]!).toBeLessThanOrEqual(
      report.overall.completeGroundedContext["4096"]!,
    );
    for (const slice of SLICES) {
      const metrics = report.bySlice[slice.id];
      if (metrics.answerable === 0) {
        expect(metrics.completeGroundedContext["512"]).toBeNull();
        continue;
      }
      expect(metrics.completeGroundedContext["512"]).not.toBeNull();
      expect(metrics.completeGroundedContext["4096"]).not.toBeNull();
      expect(metrics.completeGroundedContext["512"]!).toBeLessThanOrEqual(
        metrics.completeGroundedContext["4096"]!,
      );
    }
  });

  test("completeGroundedContext is deterministic across a fresh run", async () => {
    const second = await runWithoutNetwork();
    expect(second.hardGates).toEqual(report.hardGates);
    expect(second.overall.completeGroundedContext).toEqual(
      report.overall.completeGroundedContext,
    );
    expect(second.overall.recallAt5).toBe(report.overall.recallAt5);
    expect(second.overall.allSupportAt5).toBe(report.overall.allSupportAt5);
    expect(second.overall.ndcgAt10).toBe(report.overall.ndcgAt10);
    expect(second.overall.correctAbstentionRate).toBe(report.overall.correctAbstentionRate);
    expect(second.locatorMetrics).toEqual(report.locatorMetrics);
    for (const slice of SLICES) {
      expect(second.bySlice[slice.id].completeGroundedContext).toEqual(
        report.bySlice[slice.id].completeGroundedContext,
      );
      expect(second.bySlice[slice.id].allSupportAt5).toBe(
        report.bySlice[slice.id].allSupportAt5,
      );
    }
    expect(fetchCalls).toBe(0);
  }, 45_000);

  test("per-slice Wilson 95% intervals are well-formed and contain their point estimates", () => {
    const rows = [report.overall, ...SLICES.map((slice) => report.bySlice[slice.id])];
    for (const row of rows) {
      const pairs: Array<[string, number | null, [number, number] | null]> = [
        ["recallAt5", row.recallAt5, row.recallAt5Ci95],
        ["ndcgAt10", row.ndcgAt10, row.ndcgAt10Ci95],
        ["allSupportAt5", row.allSupportAt5, row.allSupportAt5Ci95],
        ["correctAbstentionRate", row.correctAbstentionRate, row.correctAbstentionRateCi95],
        ["falseAnswerRate", row.falseAnswerRate, row.falseAnswerRateCi95],
      ];
      for (const key of BUDGET_KEYS) {
        pairs.push([
          `completeGroundedContext@${key}`,
          row.completeGroundedContext[key],
          row.completeGroundedContextCi95[key],
        ]);
      }
      for (const [, rate, interval] of pairs) {
        if (rate === null && interval === null) continue;
        expect(rate).not.toBeNull();
        expect(interval).not.toBeNull();
        if (rate === null || interval === null) continue;
        expect(interval[0]).toBeGreaterThanOrEqual(0);
        expect(interval[1]).toBeLessThanOrEqual(1);
        expect(interval[0]).toBeLessThanOrEqual(interval[1]);
        expect(interval[0]).toBeLessThanOrEqual(rate + 1e-6);
        expect(rate).toBeLessThanOrEqual(interval[1] + 1e-6);
      }
    }
  });
});

describe("evidence locator verification gate", () => {
  test("every retrieved gold locator verifies and every fabrication is rejected", () => {
    const metrics = report.locatorMetrics;
    expect(metrics.totalChecked).toBeGreaterThan(0);
    expect(metrics.verifiedCount).toBe(metrics.totalChecked);
    expect(metrics.verifiedRate).toBe(1);
    expect(metrics.verifiedRate).toBeGreaterThanOrEqual(0.98);

    expect(metrics.negativeControlsTotal).toBeGreaterThanOrEqual(SLICES.length);
    expect(metrics.negativeControlsRejected).toBe(metrics.negativeControlsTotal);
    expect(metrics.negativeControlRejectRate).toBe(1);

    for (const slice of SLICES) {
      const sliceMetrics = metrics.bySlice[slice.id];
      expect(sliceMetrics).toBeDefined();
      if (!sliceMetrics) continue;
      expect(sliceMetrics.negativeControlsTotal).toBeGreaterThan(0);
      expect(sliceMetrics.negativeControlsRejected).toBe(sliceMetrics.negativeControlsTotal);
      expect(sliceMetrics.negativeControlRejectRate).toBe(1);
    }

    const imageKind = metrics.byKind.image;
    expect(imageKind).toBeDefined();
    if (!imageKind) return;
    expect(imageKind.totalChecked).toBeGreaterThan(0);
    expect(imageKind.derivedCaptionTrueCount).toBe(imageKind.totalChecked);
    expect(imageKind.derivedCaptionTrueCount).toBeGreaterThan(0);
  });

  test("vision caption locators are marked derivedCaption: true", () => {
    const captionIds = new Set(
      report.ingestion.find((entry) => entry.key === "vision_caption")?.evidenceIds ?? [],
    );
    expect(captionIds.size).toBeGreaterThan(0);
    const visionOutcomes = report.outcomes.filter(
      (outcome) => outcome.slice === "vision_captions" && outcome.goldIds.length > 0,
    );
    expect(visionOutcomes.length).toBeGreaterThan(0);
    for (const outcome of visionOutcomes) {
      expect(outcome.goldIds.some((id) => captionIds.has(id))).toBe(true);
    }
    const imageKind = report.locatorMetrics.byKind.image;
    expect(imageKind?.derivedCaptionTrueCount ?? 0).toBeGreaterThan(0);
    expect(imageKind?.derivedCaptionTrueCount).toBe(imageKind?.totalChecked);
  });
});

describe("hermeticity", () => {
  test("0 network calls, 0 new CORTEX_* env vars and 0 secrets/hosts in corpus data", () => {
    expect(fetchCalls).toBe(0);
    expect(cortexEnvAfter).toEqual(cortexEnvBefore);

    const serialized = JSON.stringify({
      fixtures: FIXTURES.map((fixture) => ({
        key: fixture.key,
        filename: fixture.filename,
        sourceUri: fixture.sourceUri,
        sourceClass: fixture.sourceClass,
        note: fixture.note,
      })),
      queries: QUERIES,
    });
    const forbiddenPatterns: readonly RegExp[] = [
      /(?:127\.0\.0\.1|localhost|10\.\d+\.\d+\.\d+|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/u,
      /CORTEX_[A-Z0-9_]+/u,
      /sk-[A-Za-z0-9]{12,}/u,
      /BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY/u,
    ];
    for (const pattern of forbiddenPatterns) {
      expect(pattern.test(serialized)).toBe(false);
    }

    const markdown = renderMarkdown(report);
    expect(markdown).toContain("# Cortex Document Intelligence");
    expect(markdown).toContain("Evidence locator verification gate");
    expect(markdown).toContain("Summary metrics");
    expect(markdown).toContain("Per-slice Wilson 95% confidence intervals");
    expect(() => JSON.parse(JSON.stringify(report))).not.toThrow();
  });
});

/**
 * Citation & locator exactness across parcel formats (code, Markdown, PDF,
 * CSV, JSON, HTML) plus multi-hop evidence.
 *
 * Exercises the real core locator extractor/verifier and `assertBelief()`
 * quote conformance so the citation-conformance eval proves 100% verbatim
 * quote & locator exactness beyond plain-text evidence rows.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  CortexError,
  extractEvidenceLocator,
  generateKeypair,
  verifyEvidenceLocator,
  type EvidenceLocatorKind,
  type EvidenceRecord,
} from "@mocaos/cortex-core";

interface FormatFixture {
  key: string;
  sourceUri: string;
  content: string;
  metadata: Record<string, unknown>;
  quote: string;
  nonVerbatim: string;
  expectedKind: EvidenceLocatorKind;
}

const FIXTURES: readonly FormatFixture[] = [
  {
    key: "code",
    sourceUri: "github://acme/repo/src/exporters/legacy.ts",
    content:
      "export function formatDuration(valueMs: number): string {\n  return `${valueMs}ms`;\n}",
    metadata: {
      headingPath: ["src/exporters/legacy.ts#formatDuration"],
      heading: "formatDuration",
      startLine: 18,
      endLine: 20,
    },
    quote: "export function formatDuration(valueMs: number): string {",
    nonVerbatim: "EXPORT FUNCTION FORMATDURATION(VALUEMS: NUMBER): STRING {",
    expectedKind: "section",
  },
  {
    key: "markdown",
    sourceUri: "upload://policy.md",
    content: "Security > Approvals\n\nEvery production change needs a director approval before merge.",
    metadata: {
      headingPath: ["Security", "Approvals"],
      heading: "Approvals",
      startLine: 42,
      endLine: 58,
    },
    quote: "Every production change needs a director approval before merge.",
    nonVerbatim: "every production change needs a director approval before merge.",
    expectedKind: "section",
  },
  {
    key: "pdf",
    sourceUri: "upload://Supplier Agreement.pdf",
    content:
      "## Page 17\n\n## 8.2\n\nEither party may terminate this agreement with thirty (30) days written notice.",
    metadata: {
      format: "pdf",
      pageNumber: 17,
      headingPath: ["Page 17", "8.2"],
      heading: "8.2",
      startLine: 40,
      endLine: 42,
    },
    quote: "Either party may terminate this agreement with thirty (30) days written notice.",
    nonVerbatim: "Either party may terminate this agreement with thirty (30) days WRITTEN notice.",
    expectedKind: "page",
  },
  {
    key: "csv",
    sourceUri: "upload://budget.csv",
    content: "# Budget 2027\n\n| Metric | Q1 |\n| --- | --- |\n| Revenue | 100 |",
    metadata: {
      format: "csv",
      headingPath: ["Budget 2027"],
      heading: "Budget 2027",
      cellRange: "B3",
      startLine: 4,
      endLine: 5,
    },
    quote: "| Revenue | 100 |",
    nonVerbatim: "| Revenue | 1000 |",
    expectedKind: "table_cell",
  },
  {
    key: "json",
    sourceUri: "upload://config.json",
    content: "# Config\n\n## Limits\n\nThe hard quota is 70 units per tenant.",
    metadata: {
      format: "json",
      headingPath: ["Config", "Limits"],
      heading: "Limits",
      startLine: 7,
      endLine: 8,
    },
    quote: "The hard quota is 70 units per tenant.",
    nonVerbatim: "The hard quota is 71 units per tenant.",
    expectedKind: "section",
  },
  {
    key: "html",
    sourceUri: "upload://page.html",
    content: "# Operations Handbook\n\n## Escalation\n\nPage the duty engineer within 15 minutes.",
    metadata: {
      format: "html",
      headingPath: ["Operations Handbook", "Escalation"],
      heading: "Escalation",
      startLine: 12,
      endLine: 14,
    },
    quote: "Page the duty engineer within 15 minutes.",
    nonVerbatim: "Page the duty engineer within fifteen minutes.",
    expectedKind: "section",
  },
];

describe("citation & locator conformance across formats", () => {
  test("every format locator extracts and independently verifies (100% exactness)", () => {
    for (const fixture of FIXTURES) {
      const contentHash = `hash-${fixture.key}`;
      const locator = extractEvidenceLocator({
        content: fixture.content,
        sourceUri: fixture.sourceUri,
        contentHash,
        metadata: fixture.metadata,
      });
      expect(locator.kind).toBe(fixture.expectedKind);
      expect(locator.sourceUri).toBe(fixture.sourceUri);
      expect(locator.contentHash).toBe(contentHash);
      expect(
        verifyEvidenceLocator(locator, {
          content: fixture.content,
          contentHash,
          sourceUri: fixture.sourceUri,
          metadata: fixture.metadata,
        }),
      ).toEqual({ verified: true, reasons: [] });
    }
  });

  test("verbatim quotes accept, non-verbatim quotes reject and multi-hop citations resolve 100%", async () => {
    const engine = new CortexEngine({ now: () => Date.UTC(2026, 11, 24, 12, 0, 0) });
    const human = generateKeypair("human:citation-format-curator", "human");
    engine.registerPrincipal(human);
    try {
      const scope = engine.createScope({ name: "Citation Formats", kind: "team" }, human);
      const records = new Map<string, EvidenceRecord>();
      for (const fixture of FIXTURES) {
        const record = await engine.recordEvidence(
          {
            scopeId: scope.id,
            content: fixture.content,
            sourceUri: fixture.sourceUri,
            sourceClass: "doc",
            metadata: fixture.metadata,
          },
          human,
        );
        records.set(fixture.key, record);
        const belief = await engine.assertBelief(
          {
            scopeId: scope.id,
            kind: "fact",
            claimKey: `citation#${fixture.key}`,
            content: fixture.quote,
            derivedFrom: [record.id],
            quotes: [{ evidence_id: record.id, quote: fixture.quote } as unknown as string],
          },
          human,
        );
        expect(belief.metadata?.quotes).toEqual([fixture.quote]);

        let failure: CortexError | undefined;
        try {
          await engine.assertBelief(
            {
              scopeId: scope.id,
              kind: "fact",
              claimKey: `citation#${fixture.key}#paraphrase`,
              content: fixture.nonVerbatim,
              derivedFrom: [record.id],
              quotes: [{ evidence_id: record.id, quote: fixture.nonVerbatim } as unknown as string],
            },
            human,
          );
        } catch (error) {
          failure = error as CortexError;
        }
        expect(failure?.code).toBe("quote_not_verbatim");
      }

      const multiHop = await engine.assertBelief(
        {
          scopeId: scope.id,
          kind: "fact",
          claimKey: "citation#multi_hop",
          content: "Durations are in ms and termination needs thirty days written notice.",
          derivedFrom: [
            records.get("code")?.id as string,
            records.get("pdf")?.id as string,
          ],
          quotes: [
            {
              evidence_id: records.get("code")?.id,
              quote: FIXTURES[0]?.quote,
            } as unknown as string,
            {
              evidence_id: records.get("pdf")?.id,
              quote: FIXTURES[2]?.quote,
            } as unknown as string,
          ],
        },
        human,
      );
      expect(multiHop.standing).toBe("accepted");
      expect(multiHop.metadata?.quotes).toEqual([FIXTURES[0]?.quote, FIXTURES[2]?.quote]);

      let misattributed: CortexError | undefined;
      try {
        await engine.assertBelief(
          {
            scopeId: scope.id,
            kind: "fact",
            claimKey: "citation#misattributed",
            content: "Misattributed quote.",
            derivedFrom: [
              records.get("code")?.id as string,
              records.get("pdf")?.id as string,
            ],
            quotes: [
              {
                evidence_id: records.get("code")?.id,
                quote: FIXTURES[2]?.quote,
              } as unknown as string,
            ],
          },
          human,
        );
      } catch (error) {
        misattributed = error as CortexError;
      }
      expect(misattributed?.code).toBe("quote_not_found");
    } finally {
      engine.close();
    }
  });
});

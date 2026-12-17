/**
 * Wave 41 slice E — structured evidence locators.
 *
 * Positive extraction + independent verification for every rich source format
 * (PDF pages, spreadsheets, document sections/lines, XML paths, vision-derived
 * captions, plain document fallback), paired negative controls for every
 * verifier rule, and compact credential-free citation formatting.
 */

import { describe, expect, test } from "bun:test";

import {
  extractEvidenceLocator,
  formatEvidenceLocator,
  verifyEvidenceLocator,
  type EvidenceLocator,
  type EvidenceLocatorEvidence,
  type EvidenceLocatorInput,
} from "../src/evidence-locator.ts";

function verifiedFor(
  input: EvidenceLocatorInput,
): { locator: EvidenceLocator; evidence: EvidenceLocatorEvidence } {
  const locator = extractEvidenceLocator(input);
  const evidence: EvidenceLocatorEvidence = {
    content: input.content,
    ...(input.contentHash !== undefined ? { contentHash: input.contentHash } : {}),
    ...(input.sourceUri !== undefined ? { sourceUri: input.sourceUri } : {}),
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
  };
  expect(verifyEvidenceLocator(locator, evidence)).toEqual({ verified: true, reasons: [] });
  return { locator, evidence };
}

const PDF_CONTENT = [
  "## Page 17",
  "",
  "## 8.2",
  "",
  "Either party may terminate this agreement with thirty (30) days written notice.",
].join("\n");

const PDF_INPUT: EvidenceLocatorInput = {
  content: PDF_CONTENT,
  sourceUri: "upload://Supplier Agreement.pdf",
  contentHash: "hash-pdf-17",
  metadata: {
    filename: "Supplier Agreement.pdf",
    format: "pdf",
    pageNumber: 17,
    headingPath: ["Page 17", "8.2"],
    heading: "8.2",
  },
};

const XLSX_CONTENT = [
  "## Forecast 2027",
  "",
  "| Metric | Q1 | Q2 |",
  "| --- | --- | --- |",
  "| Revenue | 100 | 120 |",
  "| EBITDA | 20 | 24 |",
].join("\n");

const XLSX_INPUT: EvidenceLocatorInput = {
  content: XLSX_CONTENT,
  sourceUri: "upload://Financial Plan.xlsx",
  contentHash: "hash-xlsx-forecast",
  metadata: {
    filename: "Financial Plan.xlsx",
    format: "xlsx",
    headingPath: ["Forecast 2027"],
    heading: "Forecast 2027",
    sheet: "Forecast 2027",
    cellRange: "D38",
    startLine: 120,
    endLine: 180,
    contentHash: "hash-chunk-body",
  },
};

const DOCX_CONTENT =
  "Security > Approvals\n\nEvery production change needs a director's approval before merge.";

const DOCX_INPUT: EvidenceLocatorInput = {
  content: DOCX_CONTENT,
  sourceUri: "github://acme/handbook/policy.md",
  contentHash: "hash-policy-approvals",
  metadata: {
    headingPath: ["Security", "Approvals"],
    heading: "Approvals",
    startLine: 42,
    endLine: 58,
  },
};

const XML_CONTENT = [
  "# erp \u2014 erp export",
  "",
  "- **erp**",
  "",
  '## order (id="ORD-7781")',
  "",
  '- **line** (sku="A-1"): 2',
].join("\n");

const XML_INPUT: EvidenceLocatorInput = {
  content: XML_CONTENT,
  sourceUri: "upload://erp-export.xml",
  contentHash: "hash-xml-order",
  metadata: {
    filename: "erp-export.xml",
    format: "xml",
    rootTag: "erp",
    headingPath: ["erp", 'order (id="ORD-7781")'],
    heading: 'order (id="ORD-7781")',
  },
};

const VISION_CONTENT = [
  "> Source: upload://architecture.pptx (page 4)",
  "",
  "A layered service architecture diagram with three tiers.",
].join("\n");

const VISION_METADATA: Record<string, unknown> = {
  parentSourceUri: "upload://architecture.pptx",
  parentEvidenceId: "ev_parent_1",
  pageNumber: 4,
  imageSha256: "a".repeat(64),
  mediaName: "slide4.png",
  modelId: "vision-model",
  visionTitle: "Architecture",
};

const VISION_INPUT: EvidenceLocatorInput = {
  content: VISION_CONTENT,
  sourceUri: `vision://upload://architecture.pptx#${"a".repeat(16)}`,
  contentHash: "hash-vision",
  metadata: VISION_METADATA,
};

const DOCUMENT_INPUT: EvidenceLocatorInput = {
  content: "Unstructured meeting note without headings, pages or table markers.",
  sourceUri: "upload://notes.txt",
  contentHash: "hash-notes",
  metadata: { filename: "notes.txt" },
};

describe("extractEvidenceLocator + verifyEvidenceLocator — positive formats", () => {
  test("PDF page and clause coordinates verify and format", () => {
    const { locator } = verifiedFor(PDF_INPUT);
    expect(locator.kind).toBe("page");
    expect(locator.page).toBe(17);
    expect(locator.pageEnd).toBeUndefined();
    expect(locator.headingPath).toEqual(["8.2"]);
    expect(locator.section).toBe("8.2");
    expect(locator.contentHash).toBe("hash-pdf-17");
    expect(locator.sourceUri).toBe("upload://Supplier Agreement.pdf");
    expect(formatEvidenceLocator(locator)).toBe("Supplier Agreement.pdf \u00b7 p. 17 \u00b7 \u00a78.2");
  });

  test("multi-page OCR markers expose page and pageEnd", () => {
    const content = "## Page 3\n\nFirst page text.\n\n## Page 4\n\nSecond page text.";
    const input: EvidenceLocatorInput = {
      content,
      sourceUri: "upload://Quarterly Report.pdf",
      contentHash: "hash-report-p3-4",
      metadata: { format: "pdf" },
    };
    const { locator } = verifiedFor(input);
    expect(locator.kind).toBe("page");
    expect(locator.page).toBe(3);
    expect(locator.pageEnd).toBe(4);
    expect(formatEvidenceLocator(locator)).toBe("Quarterly Report.pdf \u00b7 pp. 3\u20134");
  });

  test("spreadsheet sheet + cell coordinates verify and format", () => {
    const { locator } = verifiedFor(XLSX_INPUT);
    expect(locator.kind).toBe("table_cell");
    expect(locator.sheet).toBe("Forecast 2027");
    expect(locator.cellRange).toBe("D38");
    expect(locator.row).toBe(38);
    expect(locator.column).toBe("D");
    expect(locator.startLine).toBe(120);
    expect(locator.endLine).toBe(180);
    expect(formatEvidenceLocator(locator)).toBe(
      "Financial Plan.xlsx \u00b7 Forecast 2027 \u00b7 D38",
    );
  });

  test("spreadsheet table under a Markdown sheet heading is detected without metadata.sheet", () => {
    const input: EvidenceLocatorInput = {
      content: XLSX_CONTENT,
      sourceUri: "upload://Financial Plan.xlsx",
      contentHash: "hash-sheet-heading",
      metadata: { cellRange: "B4:D12" },
    };
    const { locator } = verifiedFor(input);
    expect(locator.kind).toBe("table_cell");
    expect(locator.sheet).toBe("Forecast 2027");
    expect(locator.cellRange).toBe("B4:D12");
    expect(locator.row).toBeUndefined();
    expect(formatEvidenceLocator(locator)).toBe(
      "Financial Plan.xlsx \u00b7 Forecast 2027 \u00b7 B4:D12",
    );
  });

  test("document section + line range coordinates verify and format", () => {
    const { locator } = verifiedFor(DOCX_INPUT);
    expect(locator.kind).toBe("section");
    expect(locator.headingPath).toEqual(["Security", "Approvals"]);
    expect(locator.section).toBe("Approvals");
    expect(locator.startLine).toBe(42);
    expect(locator.endLine).toBe(58);
    expect(formatEvidenceLocator(locator)).toBe(
      "policy.md \u00b7 Security > Approvals \u00b7 L42\u2013L58",
    );
  });

  test("Markdown headings alone derive a section locator", () => {
    const input: EvidenceLocatorInput = {
      content: "# Security\n\n## Approvals\n\nApproval requires a director.",
      sourceUri: "file:///docs/policy.md",
      contentHash: "hash-md-headings",
    };
    const { locator } = verifiedFor(input);
    expect(locator.kind).toBe("section");
    expect(locator.headingPath).toEqual(["Security", "Approvals"]);
    expect(locator.section).toBe("Approvals");
    expect(formatEvidenceLocator(locator)).toBe("policy.md \u00b7 Security > Approvals");
  });

  test("XML hierarchy metadata derives an exact xml path", () => {
    const { locator } = verifiedFor(XML_INPUT);
    expect(locator.kind).toBe("xml_path");
    expect(locator.xmlPath).toBe("/erp/order[@id='ORD-7781']");
    expect(locator.headingPath).toEqual(["erp", 'order (id="ORD-7781")']);
    expect(formatEvidenceLocator(locator)).toBe(
      "erp-export.xml \u00b7 /erp/order[@id='ORD-7781']",
    );
  });

  test("raw XML content derives the same hierarchy path without metadata", () => {
    const input: EvidenceLocatorInput = {
      content: '<erp><order id="ORD-7781"><line sku="A-1"/></order></erp>',
      sourceUri: "upload://erp.xml",
      contentHash: "hash-raw-xml",
    };
    const { locator } = verifiedFor(input);
    expect(locator.kind).toBe("xml_path");
    expect(locator.xmlPath).toBe("/erp/order[@id='ORD-7781']");
  });

  test("vision-derived caption is always marked derivedCaption: true", () => {
    const { locator } = verifiedFor(VISION_INPUT);
    expect(locator.kind).toBe("image");
    expect(locator.derivedCaption).toBe(true);
    expect(locator.parentSourceUri).toBe("upload://architecture.pptx");
    expect(locator.parentEvidenceId).toBe("ev_parent_1");
    expect(locator.page).toBe(4);
    expect(locator.imageSha256).toBe("a".repeat(64));
    expect(locator.mediaName).toBe("slide4.png");
    expect(formatEvidenceLocator(locator)).toBe(
      "architecture.pptx \u00b7 p. 4 \u00b7 image (derived caption)",
    );
  });

  test("plain document fallback has no fabricated coordinates", () => {
    const { locator } = verifiedFor(DOCUMENT_INPUT);
    expect(locator.kind).toBe("document");
    expect(locator.page).toBeUndefined();
    expect(locator.sheet).toBeUndefined();
    expect(locator.xmlPath).toBeUndefined();
    expect(locator.headingPath).toBeUndefined();
    expect(formatEvidenceLocator(locator)).toBe("notes.txt");
  });

  test("line-only content evidence verifies against real content bounds", () => {
    const content = "line one\nline two\nline three";
    const locator: EvidenceLocator = {
      kind: "lines",
      sourceUri: "upload://notes.txt",
      contentHash: "hash-lines",
      startLine: 2,
      endLine: 3,
    };
    expect(
      verifyEvidenceLocator(locator, {
        content,
        contentHash: "hash-lines",
        sourceUri: "upload://notes.txt",
      }),
    ).toEqual({ verified: true, reasons: [] });
    expect(formatEvidenceLocator(locator)).toBe("notes.txt \u00b7 L2\u2013L3");
  });
});

describe("verifyEvidenceLocator — negative controls (one per rule)", () => {
  test("wrong contentHash -> content_hash_mismatch", () => {
    const { locator, evidence } = verifiedFor(PDF_INPUT);
    const fabricated: EvidenceLocator = { ...locator, contentHash: "fabricated-hash" };
    expect(verifyEvidenceLocator(fabricated, evidence)).toEqual({
      verified: false,
      reasons: ["content_hash_mismatch"],
    });
  });

  test("fabricated PDF page number -> page_unverified", () => {
    const { locator, evidence } = verifiedFor(PDF_INPUT);
    const fabricated: EvidenceLocator = { ...locator, page: 99 };
    expect(verifyEvidenceLocator(fabricated, evidence)).toEqual({
      verified: false,
      reasons: ["page_unverified"],
    });
  });

  test("fabricated pageEnd beyond the evidence markers -> page_unverified", () => {
    const { locator, evidence } = verifiedFor(PDF_INPUT);
    const fabricated: EvidenceLocator = { ...locator, pageEnd: 18 };
    expect(verifyEvidenceLocator(fabricated, evidence)).toEqual({
      verified: false,
      reasons: ["page_unverified"],
    });
  });

  test("out-of-range line span vs metadata -> line_range_unverified", () => {
    const { locator, evidence } = verifiedFor(DOCX_INPUT);
    const fabricated: EvidenceLocator = { ...locator, startLine: 500, endLine: 700 };
    expect(verifyEvidenceLocator(fabricated, evidence)).toEqual({
      verified: false,
      reasons: ["line_range_unverified"],
    });
  });

  test("out-of-range line span vs content lines -> line_range_unverified", () => {
    const evidence: EvidenceLocatorEvidence = {
      content: "line one\nline two\nline three",
      contentHash: "hash-lines",
      sourceUri: "upload://notes.txt",
    };
    const fabricated: EvidenceLocator = {
      kind: "lines",
      sourceUri: "upload://notes.txt",
      contentHash: "hash-lines",
      startLine: 4,
      endLine: 6,
    };
    expect(verifyEvidenceLocator(fabricated, evidence)).toEqual({
      verified: false,
      reasons: ["line_range_unverified"],
    });
  });

  test("wrong sheet name -> sheet_unverified", () => {
    const { locator, evidence } = verifiedFor(XLSX_INPUT);
    const fabricated: EvidenceLocator = { ...locator, sheet: "Forecast 2028" };
    expect(verifyEvidenceLocator(fabricated, evidence)).toEqual({
      verified: false,
      reasons: ["sheet_unverified"],
    });
  });

  test("mismatched imageSha256 -> image_sha_mismatch", () => {
    const { locator, evidence } = verifiedFor(VISION_INPUT);
    const fabricated: EvidenceLocator = { ...locator, imageSha256: "b".repeat(64) };
    expect(verifyEvidenceLocator(fabricated, evidence)).toEqual({
      verified: false,
      reasons: ["image_sha_mismatch"],
    });
  });

  test("missing imageSha256 on kind image -> image_sha_mismatch", () => {
    const { locator, evidence } = verifiedFor(VISION_INPUT);
    const fabricated: EvidenceLocator = { ...locator };
    delete fabricated.imageSha256;
    expect(verifyEvidenceLocator(fabricated, evidence)).toEqual({
      verified: false,
      reasons: ["image_sha_mismatch"],
    });
  });

  test("fabricated section heading -> section_unverified", () => {
    const { locator, evidence } = verifiedFor(DOCX_INPUT);
    const fabricated: EvidenceLocator = {
      ...locator,
      headingPath: ["Security", "Imaginary"],
      section: "Imaginary",
    };
    expect(verifyEvidenceLocator(fabricated, evidence)).toEqual({
      verified: false,
      reasons: ["section_unverified"],
    });
  });

  test("fabricated PDF clause label -> section_unverified", () => {
    const { locator, evidence } = verifiedFor(PDF_INPUT);
    const fabricated: EvidenceLocator = { ...locator, section: "9.9 Fabricated" };
    expect(verifyEvidenceLocator(fabricated, evidence)).toEqual({
      verified: false,
      reasons: ["section_unverified"],
    });
  });

  test("disguised derivedCaption: false on vision:// evidence -> derived_caption_disguised", () => {
    const { locator, evidence } = verifiedFor(VISION_INPUT);
    const fabricated: EvidenceLocator = { ...locator, derivedCaption: false };
    expect(verifyEvidenceLocator(fabricated, evidence)).toEqual({
      verified: false,
      reasons: ["derived_caption_disguised"],
    });
  });
});

describe("formatEvidenceLocator — clean deterministic citations", () => {
  test("extracts clean filenames from upload, github and file URIs", () => {
    expect(
      formatEvidenceLocator({
        kind: "page",
        sourceUri: "upload://Supplier Agreement.pdf",
        page: 17,
      }),
    ).toBe("Supplier Agreement.pdf \u00b7 p. 17");
    expect(
      formatEvidenceLocator({
        kind: "section",
        sourceUri: "github://acme/handbook/policy.md",
        headingPath: ["Security", "Approvals"],
        startLine: 42,
        endLine: 58,
      }),
    ).toBe("policy.md \u00b7 Security > Approvals \u00b7 L42\u2013L58");
    expect(
      formatEvidenceLocator({
        kind: "page",
        sourceUri: "file:///srv/docs/Supplier%20Agreement.pdf",
        page: 2,
      }),
    ).toBe("Supplier Agreement.pdf \u00b7 p. 2");
  });

  test("extracts clean filenames from vision:// URIs (nested and via parentSourceUri)", () => {
    expect(
      formatEvidenceLocator({
        kind: "image",
        sourceUri: `vision://upload://architecture.pptx#${"c".repeat(16)}`,
        page: 4,
        derivedCaption: true,
      }),
    ).toBe("architecture.pptx \u00b7 p. 4 \u00b7 image (derived caption)");
    expect(
      formatEvidenceLocator({
        kind: "image",
        sourceUri: `vision://upload://architecture.pptx#${"c".repeat(16)}`,
        parentSourceUri: "upload://architecture.pptx",
        mediaName: "slide4.png",
        page: 4,
        derivedCaption: true,
      }),
    ).toBe("architecture.pptx \u00b7 p. 4 \u00b7 image (derived caption)");
  });

  test("never leaks query tokens or authority credentials", () => {
    const tokenized = formatEvidenceLocator({
      kind: "page",
      sourceUri:
        "https://user:secret@files.example.test/docs/Supplier Agreement.pdf?token=abc123&access_token=xyz#frag",
      page: 2,
    });
    expect(tokenized).toBe("Supplier Agreement.pdf \u00b7 p. 2");
    expect(tokenized).not.toContain("secret");
    expect(tokenized).not.toContain("token");
    expect(
      formatEvidenceLocator({
        kind: "document",
        sourceUri: "upload://policy.md?token=secret",
      }),
    ).toBe("policy.md");
  });

  test("strips control characters and ANSI escapes from labels", () => {
    const label = formatEvidenceLocator({
      kind: "section",
      sourceUri: "upload://policy.md",
      headingPath: ["Security\u0000", "Approvals\u001b[31m"],
      startLine: 42,
      endLine: 58,
    });
    expect(label).toBe("policy.md \u00b7 Security > Approvals \u00b7 L42\u2013L58");
    expect(/[\u0000-\u001F\u007F]/.test(label)).toBe(false);
  });

  test("covers table cell ranges, XML paths and page ranges", () => {
    expect(
      formatEvidenceLocator({
        kind: "table_cell",
        sourceUri: "upload://Financial Plan.xlsx",
        sheet: "Forecast 2027",
        cellRange: "D38",
      }),
    ).toBe("Financial Plan.xlsx \u00b7 Forecast 2027 \u00b7 D38");
    expect(
      formatEvidenceLocator({
        kind: "table_cell",
        sourceUri: "upload://Financial Plan.xlsx",
        sheet: "Forecast 2027",
        column: "D",
        row: 38,
      }),
    ).toBe("Financial Plan.xlsx \u00b7 Forecast 2027 \u00b7 D38");
    expect(
      formatEvidenceLocator({
        kind: "xml_path",
        sourceUri: "upload://erp-export.xml",
        xmlPath: "/erp/order[@id='ORD-7781']",
      }),
    ).toBe("erp-export.xml \u00b7 /erp/order[@id='ORD-7781']");
    expect(
      formatEvidenceLocator({
        kind: "page",
        sourceUri: "upload://Quarterly Report.pdf",
        page: 3,
        pageEnd: 5,
      }),
    ).toBe("Quarterly Report.pdf \u00b7 pp. 3\u20135");
  });
});

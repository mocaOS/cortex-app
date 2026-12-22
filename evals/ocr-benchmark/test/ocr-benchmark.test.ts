/**
 * Hermetic offline tests for the synthetic OCR benchmark (zero network).
 */

import { beforeAll, describe, expect, test } from "bun:test";

import { parseDocument } from "@mocaos/cortex-parsers";

import {
  OCR_BENCHMARK_CATEGORIES,
  OCR_BENCHMARK_EXPECTED_COUNTS,
  buildCorpusMetadata,
  materializeOcrCorpus,
  validateOcrCorpusMetadata,
  type OcrBenchmarkDoc,
} from "../src/corpus.ts";
import {
  characterErrorRate,
  checkPageOrder,
  countLayoutTagContamination,
  criticalFieldAccuracy,
  evaluateDownstreamRetrieval,
  normalizeForErrorRate,
  percentile,
  tableCellRecall,
  wordErrorRate,
} from "../src/metrics.ts";
import {
  localArm,
  prepareImageForOcr,
  resolveOcrConfigFromEnv,
  runOfflineBenchmark,
  sanitizeError,
} from "../src/runner.ts";

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PDF_MAGIC = "%PDF-";

let materialized: {
  invoice: OcrBenchmarkDoc;
  mixed: OcrBenchmarkDoc;
  nativeControls: OcrBenchmarkDoc[];
  darkCard: OcrBenchmarkDoc;
  degraded: OcrBenchmarkDoc;
};

beforeAll(async () => {
  const [invoiceDocs, mixedDocs, nativeDocs, darkDocs, degradedDocs] = await Promise.all([
    materializeOcrCorpus({ categories: ["german_invoice"], limit: 1 }),
    materializeOcrCorpus({ categories: ["mixed_pdf"], limit: 1 }),
    materializeOcrCorpus({ categories: ["native_control"] }),
    materializeOcrCorpus({ categories: ["dark_graphic_card"], limit: 1 }),
    materializeOcrCorpus({ categories: ["degraded_scan"], limit: 1 }),
  ]);
  materialized = {
    invoice: invoiceDocs[0] as OcrBenchmarkDoc,
    mixed: mixedDocs[0] as OcrBenchmarkDoc,
    nativeControls: nativeDocs,
    darkCard: darkDocs[0] as OcrBenchmarkDoc,
    degraded: degradedDocs[0] as OcrBenchmarkDoc,
  };
}, 20_000);

function magicText(bytes: Uint8Array, length: number): string {
  return Array.from(bytes.slice(0, length))
    .map((byte) => String.fromCharCode(byte))
    .join("");
}

function synthMarkdown(doc: OcrBenchmarkDoc): string {
  return `# ${doc.filename}\n\n${doc.pages
    .map((page) => `## Page ${page.pageNumber}\n\n${page.groundTruthText}`)
    .join("\n\n")}`;
}

describe("corpus metadata", () => {
  test("contains exactly 36 documents with the exact category distribution", () => {
    const metadata = buildCorpusMetadata();
    expect(metadata).toHaveLength(36);
    expect(OCR_BENCHMARK_CATEGORIES).toHaveLength(8);
    expect(validateOcrCorpusMetadata(metadata)).toEqual([]);
    for (const category of OCR_BENCHMARK_CATEGORIES) {
      const count = metadata.filter((doc) => doc.category === category).length;
      expect(count).toBe(OCR_BENCHMARK_EXPECTED_COUNTS[category]);
    }
    expect(OCR_BENCHMARK_EXPECTED_COUNTS).toEqual({
      german_invoice: 6,
      bilingual_contract: 6,
      technical_tables: 6,
      multi_column: 4,
      degraded_scan: 4,
      mixed_pdf: 4,
      native_control: 4,
      dark_graphic_card: 2,
    });
  });

  test("covers multi-page invoices, mixed PDFs, native controls and dark cards", () => {
    const metadata = buildCorpusMetadata();
    const invoices = metadata.filter((doc) => doc.category === "german_invoice");
    const multipageInvoices = invoices.filter(
      (doc) => doc.pages.length >= 2 && doc.pages.length <= 3,
    );
    expect(multipageInvoices.length).toBeGreaterThanOrEqual(2);
    expect(
      invoices.some((doc) =>
        doc.pages.some((page) => (page.tableCells ?? []).length > 0),
      ),
    ).toBe(true);
    const invoiceText = invoices.flatMap((doc) => doc.pages.map((page) => page.groundTruthText)).join("\n");
    expect(/[äöüß]/.test(invoiceText)).toBe(true);

    const mixed = metadata.filter((doc) => doc.category === "mixed_pdf");
    expect(mixed).toHaveLength(4);
    for (const doc of mixed) {
      expect(doc.expectOcrCalls).toBe(true);
      const hasNative = doc.pages.some((page) => page.kind === "native");
      const hasScanned = doc.pages.some((page) => page.kind === "scanned");
      expect(hasNative).toBe(true);
      expect(hasScanned).toBe(true);
      expect(doc.expectedOcrPageCount).toBe(
        doc.pages.filter((page) => page.kind === "scanned").length,
      );
    }

    const nativeControls = metadata.filter((doc) => doc.category === "native_control");
    expect(nativeControls).toHaveLength(4);
    for (const doc of nativeControls) {
      expect(doc.expectOcrCalls).toBe(false);
      expect(doc.expectedOcrPageCount).toBe(0);
      expect(doc.pages.every((page) => page.kind === "native")).toBe(true);
    }

    const darkCards = metadata.filter((doc) => doc.category === "dark_graphic_card");
    expect(darkCards).toHaveLength(2);
    for (const doc of darkCards) {
      expect(doc.kind).toBe("image");
      expect(doc.expectOcrCalls).toBe(true);
      expect(doc.expectedOcrPageCount).toBe(1);
      expect(doc.pages[0]?.kind).toBe("image");
    }

    for (const doc of metadata) {
      expect(doc.queries.length).toBeGreaterThanOrEqual(1);
      expect(doc.queries.length).toBeLessThanOrEqual(2);
    }
  });
});

describe("metric functions", () => {
  test("normalizeForErrorRate strips Markdown headings and LaTeX tabular boilerplate", () => {
    const markdown = "## Page 1\n\n| Position | Menge |\n| --- | ---: |\n| Stuhl | 4 |";
    const plain = "Position Menge Stuhl 4";
    expect(normalizeForErrorRate(markdown)).toBe(normalizeForErrorRate(plain));

    const latex =
      "\\begin{tabular}{lll}\n\\toprule\n\\thead{Position} & \\thead{Menge} & \\thead{EUR} \\\\\n\\midrule\nStuhl & 4 & 996,00 EUR \\\\\n\\bottomrule\n\\end{tabular}";
    const latexPlain = "Position Menge EUR Stuhl 4 996,00 EUR";
    expect(normalizeForErrorRate(latex)).toBe(normalizeForErrorRate(latexPlain));
  });

  test("characterErrorRate and wordErrorRate score positive and negative controls", () => {
    expect(characterErrorRate("hello world", "## hello\n\nworld")).toBe(0);
    expect(normalizeForErrorRate("## Hello\n\nworld")).toBe("Hello world");
    expect(characterErrorRate("hello", "hallo")).toBeCloseTo(0.2, 6);
    expect(characterErrorRate("hello", "hello there")).toBeGreaterThan(0);
    expect(characterErrorRate("", "")).toBe(0);

    expect(wordErrorRate("the quick brown fox", "the quick brown fox")).toBe(0);
    expect(wordErrorRate("the quick brown fox", "the quick fox")).toBeCloseTo(0.25, 6);
    expect(wordErrorRate("alpha beta", "gamma delta")).toBe(1);

    const longText = Array.from({ length: 800 }, (_, index) => `word${index}`).join(" ");
    expect(characterErrorRate(longText, longText)).toBe(0);
  });

  test("criticalFieldAccuracy and tableCellRecall use case-insensitive whitespace-normalized matching", () => {
    const fields = ["150 W", "2027-03-14", "DE89 3704 0044"];
    const hypothesis = "Norm:   150  w\nDate: 2027-03-14\n";
    const result = criticalFieldAccuracy(fields, hypothesis);
    expect(result.total).toBe(3);
    expect(result.matched).toBe(2);
    expect(result.rate).toBeCloseTo(2 / 3, 6);
    expect(result.missed).toEqual(["DE89 3704 0044"]);

    const all = criticalFieldAccuracy([], hypothesis);
    expect(all).toEqual({ matched: 0, total: 0, rate: 1, missed: [] });

    const cells = ["Sensor A1", "1.250,00 EUR", "540 EUR"];
    const tableMarkdown = "| Sensor A1 | 1.250,00 EUR |";
    const recall = tableCellRecall(cells, tableMarkdown);
    expect(recall.matched).toBe(2);
    expect(recall.total).toBe(3);
    expect(recall.rate).toBeCloseTo(2 / 3, 6);
  });

  test("countLayoutTagContamination counts all Nemotron-style tags and 0 on clean text", () => {
    expect(countLayoutTagContamination("Clean Markdown text and <b>bold</b>.")).toBe(0);
    const contaminated =
      "<x_12><y_3><class_2></s><predict_bbox><predict_classes><output_markdown>text<predict_no_text_in_pic><s>";
    expect(countLayoutTagContamination(contaminated)).toBe(9);
  });

  test("checkPageOrder verifies ordered, unordered and missing pages", () => {
    const ordered = "# Doc\n\n## Page 1\n\nalpha\n\n## Page 2\n\nbeta\n\n## Page 3\n\ngamma";
    expect(checkPageOrder(ordered, [1, 2, 3])).toEqual({
      ordered: true,
      foundPages: [1, 2, 3],
    });
    const reversed = "## Page 2\n\nbeta\n\n## Page 1\n\nalpha";
    const reverseResult = checkPageOrder(reversed, [1, 2]);
    expect(reverseResult.ordered).toBe(false);
    expect(reverseResult.foundPages).toEqual([2, 1]);
    expect(checkPageOrder("## Page 1\n\nonly", [1, 2]).ordered).toBe(false);
    expect(checkPageOrder("no markers", [])).toEqual({ ordered: true, foundPages: [] });
  });

  test("percentile computes p50 and p95 deterministically", () => {
    const values = [1, 2, 3, 4, 5];
    expect(percentile(values, 0.5)).toBe(3);
    expect(percentile(values, 50)).toBe(3);
    expect(percentile(values, 0.95)).toBeCloseTo(4.8, 6);
    expect(percentile(values, 95)).toBeCloseTo(4.8, 6);
    expect(percentile([7], 0.5)).toBe(7);
    expect(percentile([], 0.5)).toBe(0);
  });
});

describe("materialized fixtures", () => {
  test("generates valid PDF and PNG magic bytes with expected native/image structure", async () => {
    const invoiceBytes = Buffer.from(materialized.invoice.bytes);
    expect(magicText(materialized.invoice.bytes, 5)).toBe(PDF_MAGIC);
    expect(invoiceBytes.includes("/Subtype /Image")).toBe(true);
    expect(invoiceBytes.includes("/DCTDecode")).toBe(true);
    expect(invoiceBytes.includes("BT")).toBe(false);

    const mixedBytes = Buffer.from(materialized.mixed.bytes);
    expect(magicText(materialized.mixed.bytes, 5)).toBe(PDF_MAGIC);
    expect(mixedBytes.includes("/Subtype /Image")).toBe(true);
    expect(mixedBytes.includes("BT")).toBe(true);

    const dark = materialized.darkCard.bytes;
    expect([...dark.slice(0, 8)]).toEqual(PNG_MAGIC);

    const degraded = Buffer.from(materialized.degraded.bytes);
    expect(magicText(materialized.degraded.bytes, 5)).toBe(PDF_MAGIC);
    expect(degraded.includes("/DCTDecode")).toBe(true);
  });

  test("native controls have zero embedded images and parse through parseDocument()", async () => {
    for (const doc of materialized.nativeControls) {
      const bytes = Buffer.from(doc.bytes);
      expect(magicText(doc.bytes, 5)).toBe(PDF_MAGIC);
      expect(bytes.includes("BT")).toBe(true);
      expect(bytes.includes("/Subtype /Image")).toBe(false);
      expect(bytes.includes("/DCTDecode")).toBe(false);
      const parsed = await parseDocument(doc.bytes, doc.filename, {
        doclingUrl: "",
        allowLocalPdfToText: false,
        allowLocalOcr: false,
      });
      expect(parsed.format).toBe("pdf");
      const fields = doc.pages.flatMap((page) => page.criticalFields);
      expect(criticalFieldAccuracy(fields, parsed.markdown).rate).toBe(1);
    }
  });

  test("mixed PDF native page text extracts while scanned page has zero native text layer", async () => {
    const doc = materialized.mixed;
    const parsed = await parseDocument(doc.bytes, doc.filename, {
      doclingUrl: "",
      allowLocalPdfToText: false,
      allowLocalOcr: false,
    });
    expect(parsed.format).toBe("pdf");
    const nativePage = doc.pages.find((page) => page.kind === "native");
    const scannedPage = doc.pages.find((page) => page.kind === "scanned");
    expect(nativePage).toBeDefined();
    expect(scannedPage).toBeDefined();
    if (nativePage === undefined || scannedPage === undefined) return;
    expect(
      criticalFieldAccuracy(nativePage.criticalFields, parsed.markdown).rate,
    ).toBe(1);
    const scannedFields = criticalFieldAccuracy(scannedPage.criticalFields, parsed.markdown);
    expect(scannedFields.matched).toBe(0);
  });
});

describe("downstream retrieval and offline runner", () => {
  test("evaluateDownstreamRetrieval scores gold facts and page citations in real CortexEngine", async () => {
    const metadata = buildCorpusMetadata();
    const selected = [
      metadata.find((doc) => doc.id === "inv-03"),
      metadata.find((doc) => doc.id === "mixed-02"),
      metadata.find((doc) => doc.id === "native-02"),
    ].filter((doc): doc is NonNullable<typeof doc> => doc !== undefined);
    expect(selected).toHaveLength(3);
    const docs: Array<{ doc: OcrBenchmarkDoc; markdown: string }> = selected.map((doc) => {
      const materializedDoc: OcrBenchmarkDoc = { ...doc, bytes: new Uint8Array([1]) };
      return { doc: materializedDoc, markdown: synthMarkdown(materializedDoc) };
    });
    const summary = await evaluateDownstreamRetrieval(docs);
    const expectedQueries = selected.reduce((sum, doc) => sum + doc.queries.length, 0);
    expect(summary.queries).toBe(expectedQueries);
    expect(summary.recallAt5).toBeGreaterThanOrEqual(0.99);
    expect(summary.ndcgAt10).toBeGreaterThanOrEqual(0.8);
    expect(summary.pageCitationAccuracy).toBeGreaterThanOrEqual(0.99);
    expect(summary.completeGroundedContext).toBeGreaterThanOrEqual(0.99);
    expect(summary.perQuery.every((row) => row.retrievedIds.length > 0)).toBe(true);
  }, 15_000);

  test("offline runner is hermetic, enforces negative controls and zero tag contamination", async () => {
    const report = await runOfflineBenchmark({ categories: ["native_control"], limit: 2 });
    expect(report.mode).toBe("offline");
    expect(report.docCount).toBe(2);
    expect(report.hardGates.passed).toBe(true);
    expect(report.hardGates.nativeControlZeroOcrCalls).toBe(true);
    expect(report.hardGates.zeroTagContamination).toBe(true);
    expect(report.hardGates.pageOrder).toBe(true);
    expect(report.docs.every((doc) => doc.ocrCalls === 0)).toBe(true);
    expect(report.docs.every((doc) => doc.tagContamination === 0)).toBe(true);
    expect(report.byCategory.native_control?.docs).toBe(2);
    expect(report.downstream.queries).toBeGreaterThanOrEqual(4);
    expect(report.downstream.recallAt5).toBeGreaterThanOrEqual(0.99);
  }, 15_000);
});

function withEnv(
  overrides: Readonly<Record<string, string | undefined>>,
  run: () => void,
): void {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function pngWithTextChunk(png: Uint8Array, keyword: string, text: string): Uint8Array {
  const base = Buffer.from(png);
  const data = Buffer.from(`${keyword}\0${text}`, "latin1");
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write("tEXt", 4, "ascii");
  data.copy(chunk, 8);
  const iendTypeIndex = base.indexOf(Buffer.from("IEND", "ascii"));
  const iendChunkStart = iendTypeIndex - 4;
  return new Uint8Array(
    Buffer.concat([
      base.subarray(0, iendChunkStart),
      chunk,
      base.subarray(iendChunkStart),
    ]),
  );
}

describe("live arm isolation and L1.5 image stripping", () => {
  test("localArm pins ocrConfig: false even when CORTEX_OCR_MODEL is set", () => {
    withEnv(
      {
        CORTEX_OCR_MODEL: "external-vl-model",
        CORTEX_OCR_BASE_URL: "http://ocr.example.test/v1",
      },
      () => {
        expect(resolveOcrConfigFromEnv(process.env)).toBeDefined();
        const built = localArm().buildParseOptions(() => {});
        expect(built.options.ocrConfig).toBe(false);
        expect(built.options.ocrClient).toBeUndefined();
      },
    );
  });

  test("prepareImageForOcr strips PNG tEXt chunks before runImageOcr", () => {
    const doc = materialized.darkCard;
    const cleanBase = prepareImageForOcr(doc);
    expect(cleanBase.mime).toBe("image/png");
    expect(Buffer.from(cleanBase.bytes).includes("tEXt")).toBe(false);

    const tagged = pngWithTextChunk(cleanBase.bytes, "Comment", "leaky-image-metadata");
    expect(Buffer.from(tagged).includes("tEXt")).toBe(true);
    expect(Buffer.from(tagged).includes("leaky-image-metadata")).toBe(true);

    const prepared = prepareImageForOcr({ bytes: tagged, filename: doc.filename });
    expect(prepared.mime).toBe("image/png");
    expect(Buffer.from(prepared.bytes).includes("tEXt")).toBe(false);
    expect(Buffer.from(prepared.bytes).includes("leaky-image-metadata")).toBe(false);
    expect(Buffer.from(prepared.bytes).equals(Buffer.from(cleanBase.bytes))).toBe(true);
  });

  test("sanitizeError scrubs CORTEX_OCR_PROMPT and scheme-less path query fragments", () => {
    const prompt = "Transcribe every visible word faithfully";
    withEnv({ CORTEX_OCR_PROMPT: prompt }, () => {
      const clean = sanitizeError(
        new Error(`OCR failed at /v1/ocr?api_key=leaky-key while running ${prompt}`),
      );
      expect(clean).not.toContain(prompt);
      expect(clean).not.toContain("?api_key");
      expect(clean).not.toContain("leaky-key");
      expect(clean).toContain("/v1/ocr");
    });
  });
});

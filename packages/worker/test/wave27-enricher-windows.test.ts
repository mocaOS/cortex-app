import { describe, expect, test } from "bun:test";

import type { Embedder } from "@mocaos/cortex-core";

import {
  buildEntitySummaryText,
  buildTripleText,
  embedTextsInParallel,
  extractContextualHeaderFromPayload,
  splitEvidenceIntoWindows,
  type ExtractionWindow,
} from "../src/enricher-windows.ts";

const SESSION_HEADER = "Session: Q4 planning with Alice Okafor and Bob Weiss";
const TAIL_MARKER = "TAIL-MARKER: final decision recorded.";

/**
 * Builds a realistic multi-turn transcript of exactly `targetChars` chars.
 * The first line is the session header; the last line is a unique tail marker
 * so tail coverage can be asserted directly.
 */
function buildTranscript(targetChars: number): string {
  const tail = `\n\n${TAIL_MARKER}`;
  const budget = targetChars - tail.length;
  const lines: string[] = [SESSION_HEADER, ""];
  let turn = 0;
  let body = lines.join("\n");
  while (body.length < budget) {
    turn += 1;
    lines.push(
      `Turn ${turn} (Alice): The roadmap for quarter ${Math.floor(turn / 8)} needs the museum partnership, the budget review, and a signed contract with the Cologne venue before the launch.`,
    );
    lines.push(
      `Turn ${turn} (Bob): Agreed, but the compliance review has to land first and the archive migration must stay on schedule.`,
    );
    body = lines.join("\n");
  }
  body = body.slice(0, budget);
  return `${body}${tail}`;
}

function expectVerbatimSlices(windows: readonly ExtractionWindow[], content: string): void {
  for (const window of windows) {
    expect(content.slice(window.startOffset, window.endOffset)).toBe(window.rawSlice);
    expect(window.endOffset - window.startOffset).toBe(window.rawSlice.length);
    expect(window.rawSlice.length).toBeGreaterThan(0);
    expect(window.startOffset).toBeGreaterThanOrEqual(0);
    expect(window.endOffset).toBeLessThanOrEqual(content.length);
  }
}

describe("splitEvidenceIntoWindows", () => {
  test("short document stays one verbatim window", () => {
    const content = `${SESSION_HEADER}\n\nShort note about the museum partnership and the budget.`;
    expect(content.length).toBeLessThanOrEqual(3_200);

    const windows = splitEvidenceIntoWindows({ id: "ev-short", content });

    expect(windows).toHaveLength(1);
    const only = windows[0]!;
    expect(only.evidenceId).toBe("ev-short");
    expect(only.windowIndex).toBe(0);
    expect(only.totalWindows).toBe(1);
    expect(only.text).toBe(content);
    expect(only.rawSlice).toBe(content);
    expect(only.startOffset).toBe(0);
    expect(only.endOffset).toBe(content.length);
    expect(only.header).toBe(SESSION_HEADER);
    expect(only.text.startsWith("[Context header:")).toBe(false);
  });

  test("22k transcript splits into overlapping ~3k windows covering start, middle and tail", () => {
    const content = buildTranscript(22_000);
    expect(content.length).toBe(22_000);

    const windows = splitEvidenceIntoWindows({
      id: "ev-transcript",
      content,
      sourceUri: "session://q4-planning",
    });

    expect(windows.length).toBeGreaterThan(3);
    expect(windows.length).toBeLessThanOrEqual(12);
    expect(windows[0]!.startOffset).toBe(0);
    expect(windows[windows.length - 1]!.endOffset).toBe(content.length);
    expect(windows[windows.length - 1]!.windowIndex).toBe(windows.length - 1);

    expectVerbatimSlices(windows, content);

    for (const window of windows) {
      expect(window.totalWindows).toBe(windows.length);
      expect(window.header).toBe(SESSION_HEADER);
      expect(window.rawSlice.length).toBeLessThanOrEqual(3_400);
      if (window.windowIndex === 0) {
        expect(window.text).toBe(window.rawSlice);
      } else {
        expect(
          window.text.startsWith(`[Context header: ${SESSION_HEADER}]\n...\n`),
        ).toBe(true);
        expect(window.text).toContain(SESSION_HEADER);
        expect(window.text.endsWith(window.rawSlice)).toBe(true);
      }
    }

    // Adjacent windows overlap; nothing is skipped between them.
    for (let i = 1; i < windows.length; i += 1) {
      expect(windows[i]!.startOffset).toBeLessThan(windows[i - 1]!.endOffset);
      expect(windows[i]!.startOffset).toBeLessThanOrEqual(windows[i - 1]!.endOffset);
    }

    // Start, middle and tail are all inside at least one window.
    const probes = [0, Math.floor(content.length / 2), content.length - 1];
    for (const probe of probes) {
      expect(
        windows.some((window) => probe >= window.startOffset && probe < window.endOffset),
      ).toBe(true);
    }
    expect(windows[windows.length - 1]!.rawSlice).toContain(TAIL_MARKER);
  });

  test("huge 60k document respects maxWindows and still covers the tail", () => {
    const content = buildTranscript(60_000);
    expect(content.length).toBe(60_000);

    const windows = splitEvidenceIntoWindows({ id: "ev-huge", content });

    expect(windows.length).toBeGreaterThan(1);
    expect(windows.length).toBeLessThanOrEqual(12);
    expect(windows[0]!.startOffset).toBe(0);
    expect(windows[windows.length - 1]!.endOffset).toBe(content.length);
    expect(windows[windows.length - 1]!.rawSlice).toContain(TAIL_MARKER);
    expectVerbatimSlices(windows, content);

    // Stride was stretched, so coverage is still contiguous end to end.
    let covered = 0;
    for (const window of windows) {
      expect(window.startOffset).toBeLessThanOrEqual(covered);
      covered = Math.max(covered, window.endOffset);
    }
    expect(covered).toBe(content.length);
  });

  test("explicit maxWindows cap keeps the tail", () => {
    const content = buildTranscript(60_000);
    const windows = splitEvidenceIntoWindows({ id: "ev-capped", content }, { maxWindows: 6 });

    expect(windows.length).toBeLessThanOrEqual(6);
    expect(windows.length).toBeGreaterThan(1);
    expect(windows[windows.length - 1]!.endOffset).toBe(content.length);
    expect(windows[windows.length - 1]!.rawSlice).toContain(TAIL_MARKER);
    expectVerbatimSlices(windows, content);
  });

  test("maxWindows 1 returns the whole document as one window", () => {
    const content = buildTranscript(22_000);
    const windows = splitEvidenceIntoWindows({ id: "ev-one", content }, { maxWindows: 1 });

    expect(windows).toHaveLength(1);
    expect(windows[0]!.rawSlice).toBe(content);
    expect(windows[0]!.startOffset).toBe(0);
    expect(windows[0]!.endOffset).toBe(content.length);
  });

  test("empty evidence yields one empty window", () => {
    const windows = splitEvidenceIntoWindows({ id: "ev-empty", content: "" });

    expect(windows).toHaveLength(1);
    expect(windows[0]!.rawSlice).toBe("");
    expect(windows[0]!.startOffset).toBe(0);
    expect(windows[0]!.endOffset).toBe(0);
    expect(windows[0]!.text).toBe("");
  });

  test("long headers snap back to a word boundary", () => {
    const firstLine = "Alpha ".repeat(60).trim();
    expect(firstLine.length).toBeGreaterThan(300);
    const content = `${firstLine}\n${"body text with words. ".repeat(700)}`;

    const windows = splitEvidenceIntoWindows(
      { id: "ev-header", content },
      { headerMaxChars: 80 },
    );
    const header = windows[0]!.header;

    expect(header.length).toBeGreaterThan(0);
    expect(header.length).toBeLessThanOrEqual(80);
    expect(firstLine.startsWith(header)).toBe(true);
    expect(firstLine[header.length]).toBe(" ");
  });

  test("window cuts land on natural boundaries when available", () => {
    const lines = Array.from(
      { length: 120 },
      (_, i) => `Line ${i}: lorem ipsum dolor sit amet consectetur adipiscing elit`,
    );
    const content = lines.join("\n");
    const windows = splitEvidenceIntoWindows({ id: "ev-lines", content });

    expect(windows.length).toBeGreaterThan(1);
    for (const window of windows.slice(0, -1)) {
      const slice = content.slice(window.startOffset, window.endOffset);
      expect(
        slice.endsWith("\n") ||
          slice.endsWith("\n\n") ||
          slice.endsWith(". ") ||
          slice.endsWith(" "),
      ).toBe(true);
    }
  });
});

describe("extractContextualHeaderFromPayload", () => {
  test("reads a contexts array of chunk/context objects", () => {
    const payload = {
      contexts: [
        { chunk: 0, context: "  Alice   leads the museum   partnership. " },
        { chunk: 1, context: "Bob owns\nthe budget." },
      ],
    };

    expect(extractContextualHeaderFromPayload(payload, 0)).toBe(
      "Alice leads the museum partnership.",
    );
    expect(extractContextualHeaderFromPayload(payload, 1)).toBe("Bob owns the budget.");
  });

  test("reads a string contexts array aligned with chunkIndex", () => {
    const payload = { contexts: ["first chunk context", "second chunk context"] };

    expect(extractContextualHeaderFromPayload(payload, 0)).toBe("first chunk context");
    expect(extractContextualHeaderFromPayload(payload, 1)).toBe("second chunk context");
    expect(extractContextualHeaderFromPayload(payload, 9)).toBeUndefined();
  });

  test("reads a single context string", () => {
    expect(
      extractContextualHeaderFromPayload({ context: "  single\ncontext\ttext " }, 0),
    ).toBe("single context text");
  });

  test("falls back to a sufficiently descriptive title only", () => {
    expect(extractContextualHeaderFromPayload({}, 0, "Museum Partnership Overview")).toBe(
      "Museum Partnership Overview",
    );
    expect(extractContextualHeaderFromPayload({}, 0, "  Short  ")).toBeUndefined();
    expect(extractContextualHeaderFromPayload({}, 0)).toBeUndefined();
    expect(
      extractContextualHeaderFromPayload({ context: "   " }, 0, "A valid fallback title"),
    ).toBe("A valid fallback title");

    const longTitle = extractContextualHeaderFromPayload({}, 0, "T".repeat(240));
    expect(longTitle).toBeDefined();
    expect(longTitle!.length).toBe(180);
  });

  test("clamps long contexts to 280 chars", () => {
    const header = extractContextualHeaderFromPayload(
      { context: "word ".repeat(100).trim() },
      0,
    );
    expect(header).toBeDefined();
    expect(header!.length).toBeLessThanOrEqual(280);
    expect(header!.length).toBeGreaterThan(0);
  });
});

describe("buildTripleText", () => {
  test("formats a clean lower-case searchable triple", () => {
    expect(buildTripleText("Alice Okafor", "FOUNDED", "Museum of Crypto Art")).toBe(
      "Alice Okafor founded Museum of Crypto Art",
    );
  });

  test("normalizes underscore predicates and trims names", () => {
    expect(buildTripleText("  Alice Okafor ", "WORKS_AT", " Museum of Crypto Art ")).toBe(
      "Alice Okafor works at Museum of Crypto Art",
    );
    expect(buildTripleText("Alice", "founded__in", "Cologne")).toBe(
      "Alice founded in Cologne",
    );
  });

  test("appends a description after a colon", () => {
    expect(
      buildTripleText("Alice Okafor", "FOUNDED", "Museum", "Founded in 2020, Cologne."),
    ).toBe("Alice Okafor founded Museum: Founded in 2020, Cologne.");
    expect(buildTripleText("Alice", "FOUNDED", "Museum", "   ")).toBe(
      "Alice founded Museum",
    );
  });

  test("clamps to 400 chars", () => {
    const text = buildTripleText("Alice", "FOUNDED", "Museum", "x".repeat(600));
    expect(text.length).toBeLessThanOrEqual(400);
    expect(text.startsWith("Alice founded Museum: xxx")).toBe(true);
  });
});

describe("buildEntitySummaryText", () => {
  test("formats name, kind, aliases and description", () => {
    expect(buildEntitySummaryText("Alice Okafor")).toBe('"Alice Okafor"');
    expect(buildEntitySummaryText("Alice Okafor", "Person")).toBe(
      '"Alice Okafor" (Person)',
    );
    expect(buildEntitySummaryText("Alice Okafor", "Person", ["Al", "Ali"])).toBe(
      '"Alice Okafor" (Person) [aka: Al, Ali]',
    );
    expect(
      buildEntitySummaryText("Alice Okafor", "Person", ["Al"], "Leads the museum partnership."),
    ).toBe('"Alice Okafor" (Person) [aka: Al]: Leads the museum partnership.');
    expect(buildEntitySummaryText("Bob", null, [], "Owns the budget.")).toBe(
      '"Bob": Owns the budget.',
    );
  });

  test("caps aliases at six and drops empty entries", () => {
    const aliases = ["a", "b", "c", "d", "e", "f", "g", "h", "", "   "];
    expect(buildEntitySummaryText("X", "Person", aliases)).toBe(
      '"X" (Person) [aka: a, b, c, d, e, f]',
    );
  });

  test("clamps to 500 chars", () => {
    const text = buildEntitySummaryText("X", "Person", [], "y".repeat(600));
    expect(text.length).toBeLessThanOrEqual(500);
    expect(text.startsWith('"X" (Person): yyy')).toBe(true);
  });
});

/** Encodes the numeric input into the first lanes and tracks pool behaviour. */
function encodeVector(text: string): Float32Array {
  const vector = new Float32Array(4);
  vector[0] = Number(text);
  vector[1] = text.length;
  vector[2] = 1;
  return vector;
}

class RecordingEmbedder implements Embedder {
  readonly id = "recording-embedder";
  readonly dim = 4;
  inFlight = 0;
  peakInFlight = 0;
  readonly batchSizes: number[] = [];
  readonly started: number[] = [];

  constructor(private readonly delayMs = 5) {}

  async embed(text: string): Promise<Float32Array> {
    const [vector] = await this.embedBatch([text]);
    return vector ?? new Float32Array(this.dim);
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    this.inFlight += 1;
    this.peakInFlight = Math.max(this.peakInFlight, this.inFlight);
    this.batchSizes.push(texts.length);
    for (const text of texts) this.started.push(Number(text));
    try {
      await new Promise((resolve) => setTimeout(resolve, this.delayMs));
      return texts.map((text) => encodeVector(text));
    } finally {
      this.inFlight -= 1;
    }
  }
}

describe("embedTextsInParallel", () => {
  test("returns an empty array without calling the embedder", async () => {
    const embedder = new RecordingEmbedder(0);
    const vectors = await embedTextsInParallel(embedder, []);

    expect(vectors).toEqual([]);
    expect(embedder.batchSizes).toHaveLength(0);
  });

  test("runs multiple batches concurrently and preserves exact index order", async () => {
    const embedder = new RecordingEmbedder(10);
    const texts = Array.from({ length: 20 }, (_, i) => String(i));

    const vectors = await embedTextsInParallel(embedder, texts, {
      batchSize: 1,
      concurrency: 4,
    });

    expect(vectors).toHaveLength(20);
    vectors.forEach((vector, index) => {
      expect(vector[0]).toBe(index);
      expect(vector[1]).toBe(String(index).length);
      expect(vector[2]).toBe(1);
    });
    expect(embedder.batchSizes).toHaveLength(20);
    expect(embedder.peakInFlight).toBeGreaterThanOrEqual(2);
    expect(embedder.peakInFlight).toBeLessThanOrEqual(4);
    expect(new Set(embedder.started).size).toBe(20);
  });

  test("honours batchSize and keeps alignment with uneven batches", async () => {
    const embedder = new RecordingEmbedder(10);
    const texts = Array.from({ length: 10 }, (_, i) => String(i));

    const vectors = await embedTextsInParallel(embedder, texts, {
      batchSize: 4,
      concurrency: 8,
    });

    expect(embedder.batchSizes.reduce((sum, size) => sum + size, 0)).toBe(10);
    expect(embedder.batchSizes.every((size) => size <= 4)).toBe(true);
    expect([...embedder.batchSizes].sort((a, b) => a - b)).toEqual([2, 4, 4]);
    vectors.forEach((vector, index) => {
      expect(vector[0]).toBe(index);
    });
  });

  test("uses default batch size 32 and clamps oversized options", async () => {
    const defaultEmbedder = new RecordingEmbedder(0);
    const texts = Array.from({ length: 70 }, (_, i) => String(i));

    const vectors = await embedTextsInParallel(defaultEmbedder, texts);
    expect(defaultEmbedder.batchSizes).toEqual([32, 32, 6]);
    expect(vectors).toHaveLength(70);
    expect(vectors[69]![0]).toBe(69);

    const clampedEmbedder = new RecordingEmbedder(0);
    const many = Array.from({ length: 130 }, (_, i) => String(i));
    await embedTextsInParallel(clampedEmbedder, many, { batchSize: 1_000, concurrency: 1_000 });
    expect(clampedEmbedder.batchSizes).toEqual([128, 2]);
    expect(clampedEmbedder.peakInFlight).toBeLessThanOrEqual(64);
  });

  test("concurrency 1 runs batches strictly one at a time", async () => {
    const embedder = new RecordingEmbedder(2);
    const texts = Array.from({ length: 6 }, (_, i) => String(i));

    const vectors = await embedTextsInParallel(embedder, texts, {
      batchSize: 2,
      concurrency: 1,
    });

    expect(embedder.peakInFlight).toBe(1);
    expect(embedder.batchSizes).toEqual([2, 2, 2]);
    vectors.forEach((vector, index) => {
      expect(vector[0]).toBe(index);
    });
  });
});

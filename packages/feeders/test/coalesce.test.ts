/**
 * Wave 16D — `chunkMarkdown` coalescing regressions.
 *
 * Bulk document ingest sets `minChars` so metadata lines, horizontal rules and
 * bare captions stop arriving as standalone chunks. These tests pin the four
 * contracts that make the change safe:
 *
 * 1. `minChars: 0` (default) keeps the exact one-chunk-per-paragraph behaviour.
 * 2. A floor coalesces short fragments inside one heading into substantive
 *    chunks while still respecting `maxChars`.
 * 3. Fenced code blocks stay atomic — prose never merges into a fence.
 * 4. Markdown headings still start new sections with distinct breadcrumbs.
 */

import { describe, expect, test } from "bun:test";

import { chunkMarkdown } from "../src/index.ts";

const MIXED_DOC = [
  "# Aurora Gateway handbook",
  "",
  "> Source: https://example.org/aurora",
  "",
  "---",
  "",
  "[Skip to content]",
  "",
  "Aurora Gateway routes payment batches to Frankfurt each night.",
  "",
  "The gateway retries failed settlements three times before parking them.",
  "",
  "Operators watch the settlement queue from the Frankfurt dashboard.",
  "",
  "Each batch carries a signed manifest of ledger entries.",
  "",
  "Frankfurt replicates every manifest to a standby region.",
  "",
  "The standby region replays manifests during a failover drill.",
  "",
].join("\n");

const PARAGRAPHS = [
  "Aurora Gateway routes payment batches to Frankfurt each night.",
  "The gateway retries failed settlements three times before parking them.",
  "Operators watch the settlement queue from the Frankfurt dashboard.",
  "Each batch carries a signed manifest of ledger entries.",
  "Frankfurt replicates every manifest to a standby region.",
  "The standby region replays manifests during a failover drill.",
];

describe("chunkMarkdown minChars", () => {
  test("default minChars preserves one chunk per paragraph", () => {
    const chunks = chunkMarkdown("upload://handbook.md", MIXED_DOC);
    expect(chunks.length).toBe(9);
    // Metadata and horizontal rules stay as their own small blocks.
    expect(chunks.map((chunk) => chunk.content)).toEqual([
      "> Source: https://example.org/aurora",
      "---",
      "[Skip to content]",
      ...PARAGRAPHS,
    ]);
    for (const chunk of chunks) {
      expect(chunk.headingPath).toEqual(["Aurora Gateway handbook"]);
    }
  });

  test("minChars coalesces metadata and short paragraphs into substantive chunks", () => {
    const chunks = chunkMarkdown("upload://handbook.md", MIXED_DOC, {
      minChars: 450,
      maxChars: 1800,
    });
    // Nine tiny fragments collapse into one or two real chunks.
    expect(chunks.length).toBeGreaterThanOrEqual(1);
    expect(chunks.length).toBeLessThanOrEqual(2);
    for (const chunk of chunks) {
      expect(chunk.content.length).toBeLessThanOrEqual(1800);
      expect(chunk.content.trim().length).toBeGreaterThan(300);
    }
    const joined = chunks.map((chunk) => chunk.content).join("\n");
    for (const paragraph of PARAGRAPHS) expect(joined).toContain(paragraph);
    expect(joined).toContain("> Source: https://example.org/aurora");
    expect(joined).toContain("[Skip to content]");
  });
});

const FENCED_DOC = [
  "# Install",
  "",
  "Short intro about installing Aurora Gateway.",
  "",
  "```bash",
  "aurora-gateway install --region frankfurt",
  "aurora-gateway verify --signed",
  "```",
  "",
  "Trailing note after the fence stays prose.",
  "",
  "## Configure",
  "",
  "Configuring the gateway is a short step.",
  "",
  "```yaml",
  "gateway:",
  "  region: frankfurt",
  "```",
  "",
  "Final paragraph with enough words to be substantive but still short overall.",
  "",
].join("\n");

describe("chunkMarkdown fenced code blocks", () => {
  test("minChars never merges prose into a fenced code block", () => {
    const chunks = chunkMarkdown("upload://code.md", FENCED_DOC, {
      minChars: 450,
      maxChars: 1800,
    });
    const fenced = chunks.filter((chunk) => chunk.content.includes("```"));
    expect(fenced.length).toBe(2);

    const bash = fenced.find((chunk) => chunk.content.includes("aurora-gateway install"));
    expect(bash).toBeDefined();
    expect(bash!.content.trim().startsWith("```bash")).toBe(true);
    expect(bash!.content.trim().endsWith("```")).toBe(true);
    expect(bash!.content).not.toContain("Short intro about installing");
    expect(bash!.content).not.toContain("Trailing note after the fence");

    const yaml = fenced.find((chunk) => chunk.content.includes("region: frankfurt"));
    expect(yaml).toBeDefined();
    expect(yaml!.content.trim().startsWith("```yaml")).toBe(true);
    expect(yaml!.content.trim().endsWith("```")).toBe(true);
    expect(yaml!.content).not.toContain("Configuring the gateway");
    expect(yaml!.content).not.toContain("Final paragraph");

    // No chunk mixes prose and a fence at all.
    for (const chunk of chunks) {
      if (chunk.content.includes("```")) {
        expect(chunk.content).not.toContain("Short intro about installing");
        expect(chunk.content).not.toContain("Configuring the gateway");
      }
    }
  });
});

const SECTIONS_DOC = [
  "# Aurora",
  "",
  "Short Aurora paragraph one.",
  "",
  "Short Aurora paragraph two.",
  "",
  "## Frankfurt",
  "",
  "Short Frankfurt paragraph one.",
  "",
  "Short Frankfurt paragraph two.",
  "",
  "### PostgreSQL 17",
  "",
  "Short PostgreSQL paragraph one.",
  "",
  "Short PostgreSQL paragraph two.",
  "",
].join("\n");

describe("chunkMarkdown heading boundaries", () => {
  test("minChars never coalesces across Markdown headings", () => {
    const chunks = chunkMarkdown("upload://sections.md", SECTIONS_DOC, {
      minChars: 450,
      maxChars: 1800,
    });
    const sections = new Map<string, string[]>();
    for (const chunk of chunks) {
      const key = chunk.headingPath.join(" > ");
      sections.set(key, [...(sections.get(key) ?? []), chunk.content]);
      expect(chunk.breadcrumb).toBe(key);
    }
    expect(new Set(sections.keys())).toEqual(
      new Set(["Aurora", "Aurora > Frankfurt", "Aurora > Frankfurt > PostgreSQL 17"]),
    );

    // Each section keeps its own prose: no chunk borrows a neighbour's text.
    for (const [breadcrumb, contents] of sections) {
      const joined = contents.join("\n");
      if (breadcrumb === "Aurora") {
        expect(joined).toContain("Short Aurora paragraph one.");
        expect(joined).not.toContain("Short Frankfurt paragraph one.");
        expect(joined).not.toContain("Short PostgreSQL paragraph one.");
      } else if (breadcrumb === "Aurora > Frankfurt") {
        expect(joined).toContain("Short Frankfurt paragraph one.");
        expect(joined).not.toContain("Short Aurora paragraph one.");
        expect(joined).not.toContain("Short PostgreSQL paragraph one.");
      } else {
        expect(joined).toContain("Short PostgreSQL paragraph one.");
        expect(joined).not.toContain("Short Aurora paragraph one.");
        expect(joined).not.toContain("Short Frankfurt paragraph one.");
      }
    }
  });
});

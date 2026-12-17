/**
 * Wave 43A — query-line-anchored packing for structured documents and modest
 * rank-weighted water-filling.
 *
 * Red-proof regressions from `evals/doc-intelligence`: on `xml_approval_9042`
 * the exact gold XML chunk ranked #1, yet a uniform equal-share slice at
 * `maxTokens = 512` cut off the compact `approval: Dr. Hartmann` line. These
 * tests pin:
 *   - structured multi-line documents keep their compact header plus the
 *     highest-scoring query-matched line and immediate neighbours inside a
 *     tight item budget (`approved` matches `approval` via `retrievalStem`);
 *   - rank-weighted water-filling keeps every fitting item at or above the
 *     minimum floor and strictly respects `usedTokens <= maxTokens`;
 *   - 4,000-char multi-hop passages from `evals/graph-quality` still surface
 *     every fact at 256 and 512 tokens (no regression).
 */

import { describe, expect, test } from "bun:test";

import {
  estimateTokensCount,
  packRecallItems,
} from "../src/excerpt.ts";

const ORDER_QUERY =
  "Who approved order ORD-9042 and at what approval level?";

interface Candidate {
  id: string;
  content: string;
}

/** Builds a ~1,200-char structured XML/Markdown chunk with the answer on line 18. */
function buildStructuredOrderDocument(answerLine: string): string {
  const lines: string[] = [
    "# complianceExport: order ORD-9042 audit trail",
    "",
  ];
  for (let index = 0; index < 15; index += 1) {
    const id = String(index + 1).padStart(2, "0");
    lines.push(`  - field-${id}: routine record detail for section ${id} of shipment`);
  }
  // Exactly line 18 (1-based): the compact answer line sits far past the head.
  lines.push(answerLine);
  for (let index = 0; index < 7; index += 1) {
    const id = String(index + 1).padStart(2, "0");
    lines.push(`  - archive-${id}: routine follow-up detail for section ${id}`);
  }
  return lines.join("\n");
}

function buildLongFillerCandidates(count: number): Candidate[] {
  return Array.from({ length: count }, (_value, index) => ({
    id: `filler-${index + 1}`,
    content:
      `Filler candidate ${index + 1}: ` +
      "ordinary archive scheduling note for the quarter ".repeat(60),
  }));
}

describe("w43 structured line-anchored excerpt packing", () => {
  test("tight 512-token pack of k=8 keeps the line-18 approval answer and stays within budget", () => {
    const answerLine =
      '  - approval: Dr. Hartmann (level="2", decision="approved", approvedBy="Dr. Hartmann")';
    const structured = buildStructuredOrderDocument(answerLine);
    expect(structured.length).toBeGreaterThanOrEqual(1_000);
    expect(structured.length).toBeLessThanOrEqual(2_000);
    expect(structured.split("\n")[17]).toBe(answerLine);
    // A naive head slice at a tight per-item budget would miss the name.
    expect(structured.slice(0, 300)).not.toContain("Dr. Hartmann");

    const candidates: Candidate[] = [
      { id: "xml-rank-1", content: structured },
      ...buildLongFillerCandidates(7),
    ];

    const result = packRecallItems(candidates, {
      query: ORDER_QUERY,
      k: 8,
      maxTokens: 512,
    });

    expect(result.items).toHaveLength(8);
    expect(result.usedTokens).toBeLessThanOrEqual(512);
    const total = result.items.reduce(
      (sum, item) => sum + estimateTokensCount(item.content),
      0,
    );
    expect(result.usedTokens).toBe(total);

    const top = result.items[0];
    expect(top?.id).toBe("xml-rank-1");
    expect(top?.content).toContain("Dr. Hartmann");
    expect(top?.content).toContain("# complianceExport: order ORD-9042 audit trail");
    // The answer line survives, not just a coincidental earlier mention.
    expect(top?.content).not.toBe(structured);
    expect(estimateTokensCount(top?.content ?? "")).toBeLessThanOrEqual(512);
  });

  test("retrievalStem folding lets query 'approved' match a line that only says 'approval'", () => {
    const answerLine = "  - approval: Dr. Hartmann (Level 3)";
    const structured = buildStructuredOrderDocument(answerLine);
    expect(structured.toLowerCase()).not.toContain("approved");
    expect(structured.split("\n")[17]).toBe(answerLine);

    const candidates: Candidate[] = [
      { id: "xml-rank-1", content: structured },
      ...buildLongFillerCandidates(7),
    ];

    const result = packRecallItems(candidates, {
      query: "Who approved ORD-9042?",
      k: 8,
      maxTokens: 512,
    });

    expect(result.usedTokens).toBeLessThanOrEqual(512);
    expect(result.items[0]?.content).toContain("Dr. Hartmann");
    expect(result.items[0]?.content).toContain("approval: Dr. Hartmann (Level 3)");
  });

  test("GFM table line anchoring keeps the matching approval row inside a tight budget", () => {
    const rows = [
      "# Budget_2027 approvals",
      "",
      "| Vorgang | Pruefer | Datum | Ergebnis |",
      "| --- | --- | --- | --- |",
      "| Budget_2027 Personal | Abteilungsleiter | 2027-01-10 | Genehmigt |",
      "| Budget_2027 Infrastruktur | Controlling | 2027-01-20 | Genehmigt |",
      "| Budget_2027 Reise | Dr. Hartmann level=2 | 2027-02-05 | approved |",
      "| Gesamtdeckel | Controlling | 2027-02-15 | Genehmigt |",
      "| archive | routine | 2027-02-16 | routine |",
      "| archive-2 | routine | 2027-02-17 | routine |",
      "| archive-3 | routine | 2027-02-18 | routine |",
    ];
    // Pad compactly to ~1,200 chars with additional routine rows.
    const tableLines = [...rows];
    let pad = 0;
    while (tableLines.join("\n").length < 1_200) {
      pad += 1;
      tableLines.push(
        `| archive-${pad} | routine reviewer ${pad} | 2027-03-${String((pad % 28) + 1).padStart(2, "0")} | routine |`,
      );
    }
    const table = tableLines.join("\n");
    const candidates: Candidate[] = [
      { id: "xlsx-rank-1", content: table },
      ...buildLongFillerCandidates(7),
    ];

    const result = packRecallItems(candidates, {
      query: ORDER_QUERY,
      k: 8,
      maxTokens: 512,
    });

    expect(result.usedTokens).toBeLessThanOrEqual(512);
    expect(result.items[0]?.content).toContain("Dr. Hartmann");
    expect(result.items[0]?.content).toContain("Budget_2027 approvals");
  });

  test("rank-weighted water-filling gives rank 1 more room than rank 8 while keeping every floor item", () => {
    const candidates: Candidate[] = Array.from({ length: 8 }, (_value, index) => ({
      id: `rank-${index + 1}`,
      content:
        `Rank ${index + 1} ordinary logistics calibration ledger. ` +
        "Background scheduling note for routine archive work. ".repeat(120),
    }));

    const result = packRecallItems(candidates, {
      query: "ordinary logistics calibration ledger",
      k: 8,
      maxTokens: 512,
    });

    expect(result.items).toHaveLength(8);
    expect(result.usedTokens).toBeLessThanOrEqual(512);
    expect((result.items[0]?.content.length ?? 0)).toBeGreaterThan(
      result.items[7]?.content.length ?? 0,
    );
  });

  test("usedTokens never exceeds maxTokens across tight budgets, including below floor", () => {
    const structured = buildStructuredOrderDocument(
      "  - approval: Dr. Hartmann (Level 3)",
    );
    const candidates: Candidate[] = [
      { id: "xml-rank-1", content: structured },
      ...buildLongFillerCandidates(7),
    ];
    for (const maxTokens of [64, 96, 128, 256, 512, 1024]) {
      const result = packRecallItems(candidates, {
        query: ORDER_QUERY,
        k: 8,
        maxTokens,
      });
      expect(result.usedTokens).toBeLessThanOrEqual(maxTokens);
      expect(result.items.length).toBeGreaterThan(0);
    }
  });

  test("case-insensitive quote anchoring is never dropped by structured line selection", () => {
    const quote = "We Keep Relearning Release Review Loops";
    const body = "We keep relearning release review loops";
    const lines: string[] = [
      "# complianceExport: order ORD-9042 approval ledger",
    ];
    for (let index = 1; index < 40; index += 1) {
      if (index === 6) {
        lines.push(
          '  - approval: Dr. Hartmann (level="2", decision="approved", approvedBy="Dr. Hartmann")',
        );
      } else if (index === 35) {
        lines.push(`  - note: ${body}`);
      } else {
        lines.push(
          `  - field-${String(index).padStart(2, "0")}: routine record detail for shipment`,
        );
      }
    }
    const structured = lines.join("\n");
    expect(structured.split("\n")).toHaveLength(40);
    expect(structured.slice(0, 1_200)).not.toContain(body);

    const result = packRecallItems([{ id: "structured-quote", content: structured }], {
      query: ORDER_QUERY,
      k: 1,
      maxTokens: 300,
      quotesById: new Map([["structured-quote", [quote]]]),
    });

    expect(result.items).toHaveLength(1);
    expect(result.usedTokens).toBeLessThanOrEqual(300);
    const content = result.items[0]?.content ?? "";
    expect(content.toLowerCase()).toContain(quote.toLowerCase());
    expect(content).toContain(body);
  });

  test("10,000 matching structured lines finish quickly and stay within maxChars", () => {
    const lines = ["# approval ledger"];
    for (let index = 0; index < 10_000; index += 1) {
      lines.push(
        `  - approval ${index}: approved level Dr. Hartmann`,
      );
    }
    const structured = lines.join("\n");
    const started = performance.now();
    const result = packRecallItems(
      [{ id: "huge-structured", content: structured }],
      {
        query: ORDER_QUERY,
        k: 1,
        maxTokens: 512,
      },
    );
    const elapsedMs = performance.now() - started;

    expect(result.usedTokens).toBeLessThanOrEqual(512);
    expect(result.items[0]?.content.length).toBeLessThanOrEqual(2_048);
    expect(result.items[0]?.content).toContain("Dr. Hartmann");
    expect(elapsedMs).toBeLessThan(100);
  });

  test("tiny maxTokens budgets 0..3 stay within budget on the k<=1 path", () => {
    for (const maxTokens of [0, 1, 2, 3]) {
      const result = packRecallItems(
        [{ id: "tiny", content: "x".repeat(400) }],
        { query: "tiny", k: 1, maxTokens },
      );
      expect(result.usedTokens).toBeLessThanOrEqual(maxTokens);
    }
  });
});

const MULTIHOP_FACTS: ReadonlyArray<{
  id: string;
  project: string;
  facts: readonly [string, string, string];
  offsets: readonly [number, number, number];
}> = [
  {
    id: "kestrel",
    project: "Kestrel",
    facts: ["KESTREL-4821", "KESTREL-7390", "KESTREL-6154"],
    offsets: [1200, 2000, 3100],
  },
  {
    id: "osprey",
    project: "Osprey",
    facts: ["OSPREY-2087", "OSPREY-9164", "OSPREY-3312"],
    offsets: [1400, 2300, 3200],
  },
  {
    id: "merlin",
    project: "Merlin",
    facts: ["MERLIN-7741", "MERLIN-5520", "MERLIN-8403"],
    offsets: [1000, 1900, 2800],
  },
  {
    id: "falcon",
    project: "Falcon",
    facts: ["FALCON-3306", "FALCON-6619", "FALCON-1184"],
    offsets: [1300, 2200, 3000],
  },
];
const MULTIHOP_MODIFIERS = ["routing", "staging", "release"] as const;
const MULTIHOP_LONG_DOCUMENT_CHARS = 4_000;

function buildLongPassage(answer: string, factOffset: number, seed: number): string {
  const filler = (index: number): string =>
    `Background operational note ${seed}-${index} records routine archive scheduling details. `;
  let prefix = "";
  let counter = 0;
  while (prefix.length < factOffset) {
    prefix += filler(counter);
    counter += 1;
  }
  prefix = prefix.slice(0, factOffset);
  let suffix = "";
  while (prefix.length + answer.length + 1 + suffix.length < MULTIHOP_LONG_DOCUMENT_CHARS) {
    suffix += filler(counter);
    counter += 1;
  }
  return `${prefix}${answer} ${suffix}`.slice(0, MULTIHOP_LONG_DOCUMENT_CHARS);
}

describe("w43 multi-hop 4,000-char passage survival (graph-quality regression guard)", () => {
  test("every gold fact survives at 256 and 512 tokens with usedTokens within budget", () => {
    const cases = MULTIHOP_FACTS.map((fixture) => {
      const query = `What is the ${MULTIHOP_MODIFIERS[0]} code, the ${MULTIHOP_MODIFIERS[1]} code, and the ${MULTIHOP_MODIFIERS[2]} code for Project ${fixture.project}?`;
      const passages = fixture.facts.map((fact, index) => {
        const modifier = MULTIHOP_MODIFIERS[index] ?? "routing";
        const answer = `The ${modifier} code for Project ${fixture.project} is ${fact}.`;
        const offset = fixture.offsets[index] ?? 2000;
        return {
          id: `${fixture.id}-${index}`,
          fact,
          content: buildLongPassage(answer, offset, index * 3),
        };
      });
      return { query, passages };
    });
    const factsTotal = cases.reduce((sum, entry) => sum + entry.passages.length, 0);
    expect(factsTotal).toBe(12);

    for (const maxTokens of [256, 512]) {
      let factsSurvived = 0;
      for (const entry of cases) {
        const packed = packRecallItems(entry.passages, {
          query: entry.query,
          k: entry.passages.length,
          maxTokens,
        });
        expect(packed.items).toHaveLength(entry.passages.length);
        expect(packed.usedTokens).toBeLessThanOrEqual(maxTokens);
        const joined = packed.items.map((item) => item.content).join("\n");
        for (const passage of entry.passages) {
          if (joined.includes(passage.fact)) factsSurvived += 1;
        }
      }
      expect(factsSurvived).toBe(factsTotal);
    }
  });
});

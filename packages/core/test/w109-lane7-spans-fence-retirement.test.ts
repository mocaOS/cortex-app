import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  EVIDENCE_BUNDLE_FENCE_CLOSE,
  EVIDENCE_BUNDLE_FENCE_OPEN,
  fenceEvidenceBundle,
} from "../src/p59-evidence-bundle.ts";
import {
  GROUNDED_PACKET_FENCE_CLOSE,
  GROUNDED_PACKET_FENCE_OPEN,
} from "../src/p68-grounded-packet.ts";
import {
  DATA_FENCE_CLOSE,
  DATA_FENCE_OPEN,
  RECALL_DATA_FENCE_CLOSE,
  RECALL_DATA_FENCE_OPEN,
  sanitizeRecallFenceAttribute,
} from "../src/data-fence.ts";
import { encodeUtf8, findUtf8ByteSpans, measureUtf8Prefix } from "../src/utf8-spans.ts";
import { fenceMultiScopeItems } from "../src/multi-scope.ts";
import {
  appendNeighborContextToFence,
  neighborChunkTemporalOk,
} from "../src/neighbor-passages.ts";

const CORE_SRC = resolve(import.meta.dir, "../src");

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir).sort()) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (entry.endsWith(".ts")) out.push(full);
  }
  return out;
}

describe("w109 lane 7 proof and fence retirement", () => {
  test("canonical fence constants and aliases stay byte-identical", () => {
    expect(DATA_FENCE_OPEN).toBe(RECALL_DATA_FENCE_OPEN);
    expect(DATA_FENCE_CLOSE).toBe(RECALL_DATA_FENCE_CLOSE);
    expect(EVIDENCE_BUNDLE_FENCE_OPEN).toBe(RECALL_DATA_FENCE_OPEN);
    expect(EVIDENCE_BUNDLE_FENCE_CLOSE).toBe(RECALL_DATA_FENCE_CLOSE);
    expect(GROUNDED_PACKET_FENCE_OPEN).toBe(RECALL_DATA_FENCE_OPEN);
    expect(GROUNDED_PACKET_FENCE_CLOSE).toBe(RECALL_DATA_FENCE_CLOSE);
    const item = {
      id: "ev-1",
      type: "evidence" as const,
      scopeId: "s <x>",
      integrity: "untrusted_external",
      content: "body",
    };
    expect(fenceEvidenceBundle("body")).toBe(
      `${RECALL_DATA_FENCE_OPEN}\nbody\n${RECALL_DATA_FENCE_CLOSE}`,
    );
    expect(fenceMultiScopeItems([item] as never)).toBe(
      `${RECALL_DATA_FENCE_OPEN}\n[evidence ev-1 scope=s <x> trust=untrusted_external] body\n${RECALL_DATA_FENCE_CLOSE}`,
    );
    expect(appendNeighborContextToFence("", ["[neighbor_context n1] x"])).toBe(
      `${RECALL_DATA_FENCE_OPEN}\n[neighbor_context n1] x\n${RECALL_DATA_FENCE_CLOSE}`,
    );
    expect(sanitizeRecallFenceAttribute("a\nb]c")).toBe("a b c");
    expect(neighborChunkTemporalOk({ recordedAt: 1, validAt: 1, expiredAt: null })).toBe(true);
  });

  test("canonical UTF-8 spans match independent byte counts and reject split pairs", () => {
    const text = "A\u00e9\u20ac\ud83d\ude00Z";
    const offsets = Array.from({ length: text.length + 1 }, (_, index) =>
      measureUtf8Prefix(text, index),
    );
    expect(offsets.map((value) => value?.utf8ByteOffset ?? null)).toEqual([
      0,
      1,
      3,
      6,
      null,
      10,
      11,
    ]);
    expect(encodeUtf8(text).length).toBe(11);
    const content = "x \u00e9 quote \u20ac quote";
    const spans = findUtf8ByteSpans(content, "quote");
    expect(spans).toHaveLength(2);
    for (const span of spans) {
      expect(Buffer.from(content, "utf8").subarray(span.start, span.end).toString("utf8")).toBe(
        "quote",
      );
    }
  });

  test("no retired duplicate declarations, raw fence literals or unresolved consumers remain", () => {
    const retiredSymbols = [
      "measurePrefix",
      "isUtf16BoundaryIndex",
      "isUtf16Boundary",
      "utf8ByteLength",
    ];
    const retiredDeclarations = [
      "function measurePrefix",
      "function isUtf16BoundaryIndex",
      "function isUtf16Boundary",
      "function utf8ByteLength",
    ];
    const files = walk(CORE_SRC);
    const violations: string[] = [];
    for (const file of files) {
      const rel = relative(CORE_SRC, file).replace(/\\/gu, "/");
      const source = readFileSync(file, "utf8");
      if (rel !== "utf8-spans.ts" && rel !== "data-fence.ts") {
        for (const symbol of retiredSymbols) {
          const pattern = new RegExp(`\\b${symbol}\\b`, "gu");
          if (pattern.test(source)) violations.push(`${rel}:${symbol}`);
        }
        const withoutComments = source
          .replace(/\/\*[\s\S]*?\*\//gu, "")
          .replace(/\/\/.*$/gmu, "");
        if (/<\\?\/?cortex_data_only/iu.test(withoutComments)) {
          violations.push(`${rel}:raw-fence-literal`);
        }
        for (const declaration of retiredDeclarations) {
          if (source.includes(declaration)) violations.push(`${rel}:${declaration}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});

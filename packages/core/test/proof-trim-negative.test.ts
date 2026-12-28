import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "../src/crypto.ts";
import { estimateTokensCount } from "../src/excerpt.ts";
import { P74_UNIFIED_FINALIZER_SCHEMA, finalizeAnyRecallResponse, verifyFinalizedResponseConsistency } from "../src/p74-unified-finalizer.ts";
import type { RecallItem, RecallResponse, RecallStats } from "../src/types.ts";

const NOW = 1_700_000_000_000, QUOTE = "Refrigerated parcels route to Green after 18:00.";
const SOURCE_URI = `file://${join(tmpdir(), "p93-31-policy.md")}`, HASH = sha256Hex(QUOTE);
const STATS: RecallStats = { scopeId: "scope:p93-31", query: "where do refrigerated parcels route", k: 8, fts: { candidates: 1, bestScore: 1 }, vector: { candidates: 0, bestScore: 0 }, ppr: { candidates: 0, bestScore: 0 }, fusedCandidates: 1, returned: 1, abstained: false, elapsedMs: 1 };

function item(overrides: Partial<RecallItem> = {}): RecallItem {
  return { id: "ev-proof-1", type: "evidence", scopeId: "scope:p93-31", score: 1, content: QUOTE, instruction: false, contentHash: HASH, integrity: "verified_internal", recordedAt: NOW, validAt: NOW - 1_000, sourceUri: SOURCE_URI, locator: { kind: "lines", sourceUri: SOURCE_URI, contentHash: HASH, revision: "rev-1", startLine: 1, endLine: 1, validAt: NOW - 1_000, recordedAt: NOW }, citations: [{ evidenceId: "ev-proof-1", contentHash: HASH, quote: QUOTE, quoteDigest: sha256Hex(QUOTE), verifiedAt: "2026-12-28T18:00:00.000Z", quoteStatus: "verified", sourceUri: SOURCE_URI }], ...overrides };
}
function response(entry: RecallItem): RecallResponse { return { status: "ok", items: [entry], watchDeltas: [], fencedContext: "", stats: { ...STATS }, instruction: false }; }
function tokensFor(entry: RecallItem): number { const { response: full } = finalizeAnyRecallResponse(response(entry), { route: "single_scope", maxTokens: 10_000, trimItemContentToBudget: true }); return estimateTokensCount(full.fencedContext); }
function finalize(entry: RecallItem, maxTokens: number) { return finalizeAnyRecallResponse(response(entry), { route: "single_scope", maxTokens, trimItemContentToBudget: true }); }

describe("p93-31 verified proof trimming", () => {
  test("fitting budget preserves complete verified citation and binding", () => {
    const input = item();
    const exact = tokensFor(input);
    const { response: out, audit } = finalize(input, exact);
    expect(audit.ok).toBe(true);
    expect(out.status).toBe("ok");
    expect(out.items).toHaveLength(1);
    const kept = out.items[0]!;
    expect(kept.content).toBe(QUOTE);
    expect(kept.citations?.[0]?.quote).toBe(QUOTE); expect(kept.citations?.[0]?.quoteDigest).toBe(sha256Hex(QUOTE));
    expect(kept.citations?.[0]?.quoteStatus).toBe("verified");
    expect(kept.locator?.contentHash).toBe(HASH);
    expect(out.fencedContext).toContain(QUOTE);
    expect(verifyFinalizedResponseConsistency(out, { route: "single_scope", maxTokens: exact }).ok).toBe(true);
  });
  test("one-token deficit withholds the whole verified unit without synthetic quote", () => {
    const input = response(item());
    const exact = tokensFor(input.items[0]!);
    const { response: out, audit } = finalizeAnyRecallResponse(input, { route: "single_scope", maxTokens: exact - 1, trimItemContentToBudget: true });
    expect(audit.schema).toBe(P74_UNIFIED_FINALIZER_SCHEMA);
    expect(audit.ok).toBe(true);
    expect(out.status).toBe("nothing_known");
    expect(out.stats.abstained).toBe(true);
    expect(out.stats.usedTokens).toBe(0);
    expect(out.items).toEqual([]); expect(out.fencedContext).toBe("");
    expect(out.abstentionReason).toBeTruthy();
    expect(JSON.stringify(out)).not.toContain("Refrigerated parcels");
    expect(input.items[0]?.content).toBe(QUOTE);
    expect(input.items[0]?.citations?.[0]?.quote).toBe(QUOTE);
  });
  test("emoji content never trims into lone surrogates at short budgets", () => {
    const content = "😀".repeat(400) + "x";
    const hasLoneSurrogate = (text: string): boolean => {
      for (let i = 0; i < text.length; i += 1) {
        const code = text.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
          if (i + 1 >= text.length || !(text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff)) return true;
          i += 1;
        } else if (code >= 0xdc00 && code <= 0xdfff) {
          return true;
        }
      }
      return false;
    };
    const entry = item({
      id: "ev-emoji",
      content,
      contentHash: sha256Hex(content),
      citations: undefined,
      locator: undefined,
    });
    for (const maxTokens of [30, 40, 50, 80, 120, 200]) {
      const { response: out, audit } = finalize(entry, maxTokens);
      expect(audit.ok).toBe(true);
      expect(["ok", "nothing_known"]).toContain(out.status);
      if (out.status === "ok") {
        expect(out.items).toHaveLength(1);
        const kept = out.items[0]!.content;
        expect(kept.length).toBeGreaterThan(0);
        expect(hasLoneSurrogate(kept)).toBe(false);
        expect(Buffer.from(kept, "utf8").toString("utf8")).toBe(kept);
        expect(out.fencedContext).toContain(kept);
      } else {
        expect(out.items).toEqual([]);
      }
      expect(hasLoneSurrogate(out.fencedContext)).toBe(false);
    }
  });

  test("overlapping/nested verified quotes are protected as one merged span", () => {
    const q1 = "Refrigerated parcels route to Green after 18:00 for all depots.";
    const q2 = "Green after 18:00";
    const content = "AAA " + q1 + " BBB";
    const contentHash = sha256Hex(content);
    const citations = [
      { evidenceId: "ev-overlap", contentHash, quote: q1, quoteDigest: sha256Hex(q1), verifiedAt: "2026-12-28T18:12:00.000Z", quoteStatus: "verified" as const, sourceUri: SOURCE_URI },
      { evidenceId: "ev-overlap", contentHash, quote: q2, quoteDigest: sha256Hex(q2), verifiedAt: "2026-12-28T18:12:00.000Z", quoteStatus: "verified" as const, sourceUri: SOURCE_URI },
    ];
    const entry = item({ id: "ev-overlap", content, contentHash, citations, locator: undefined });
    for (const maxTokens of [35, 40]) {
      const { response: out, audit } = finalize(entry, maxTokens);
      expect(audit.ok).toBe(true);
      expect(["ok", "nothing_known"]).toContain(out.status);
      if (out.status === "ok") {
        expect(out.items).toHaveLength(1);
        const kept = out.items[0]!.content;
        expect(kept).toContain(q1);
        expect(kept).toContain(q2);
      } else {
        expect(out.items).toEqual([]);
        expect(out.fencedContext).toBe("");
      }
    }
  });

  test("ordinary item trimming compatibility adds no citation or synthetic quote", () => {
    const ordinary = item({ id: "ev-ordinary-1", content: "Ordinary unverified passage survives trimmed short budgets cleanly.", contentHash: "b".repeat(64), integrity: "untrusted_external", locator: undefined, citations: undefined });
    const exact = tokensFor(ordinary);
    const { response: out, audit } = finalize(ordinary, exact - 2);
    expect(audit.ok).toBe(true);
    expect(out.status).toBe("ok");
    expect(out.items).toHaveLength(1);
    const kept = out.items[0]!;
    expect(kept.content.length).toBeGreaterThan(0);
    expect(kept.content.length).toBeLessThan(ordinary.content.length);
    expect(kept.citations).toBeUndefined();
    expect(out.fencedContext).toContain(kept.content);
    expect(out.stats.usedTokens).toBeLessThanOrEqual(exact - 2);
  });
});

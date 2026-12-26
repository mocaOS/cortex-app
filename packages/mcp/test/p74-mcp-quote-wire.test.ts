/**
 * MCP wire contract for recall citations:
 *   - a verified structured quote emits an exact non-empty `quote` plus a
 *     non-null `verified_at` timestamp;
 *   - unverified / withdrawn / legacy_ambiguous citations emit explicit
 *     `quote: null` and `verified_at: null` (never an empty string).
 */

import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import { PRIMARY_PROTOCOL_VERSION, createMcpHttpHandler } from "../src/index.ts";

const PROTOCOL_META = {
  "io.modelcontextprotocol/protocolVersion": PRIMARY_PROTOCOL_VERSION,
};

interface Harness {
  engine: CortexEngine;
  human: PrincipalKeypair;
  tool: (name: string, args: Record<string, unknown>) => Promise<any>;
}

function makeHarness(): Harness {
  const engine = new CortexEngine();
  const human = generateKeypair("pr_human", "human");
  const agent = generateKeypair("pr_agent", "agent", "machine-1", "pr_human");
  engine.registerPrincipal(human);
  engine.registerPrincipal(agent);
  const handler = createMcpHttpHandler(engine, agent, {
    defaultScopeId: DEFAULT_PRIVATE_SCOPE_ID,
  });
  const tool = async (name: string, args: Record<string, unknown>) => {
    const response = await handler(
      new Request("http://127.0.0.1:8787/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-method": "tools/call",
          "mcp-name": name,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "tools/call",
          params: { name, arguments: args, _meta: PROTOCOL_META },
        }),
      }),
    );
    const body = (await response.json()) as { result: any };
    return body.result;
  };
  return { engine, human, tool };
}

async function recordEvidence(
  h: Harness,
  content: string,
  sourceUri: string,
): Promise<string> {
  const result = await h.tool("cortex_record", {
    content,
    source_class: "human_message",
    source_uri: sourceUri,
    crypto_shred: false,
  });
  expect(result.isError).toBeUndefined();
  return result.structuredContent.evidence_id as string;
}

describe("p74 MCP recall citation quote wire", () => {
  test("verified quote is exact non-empty; withdrawn citation emits quote null and verified_at null", async () => {
    const h = makeHarness();
    const policyQuote = "finance totals must use integer cents";
    const exceptionQuote = "billing legacy tax returns decimal dollars";
    const e1 = await recordEvidence(
      h,
      `ADR clause: ${policyQuote}.`,
      "cortex://adr/ADR-17-integer-cents",
    );
    const e2 = await recordEvidence(
      h,
      `Exception EX-17: ${exceptionQuote}.`,
      "cortex://exceptions/EX-17",
    );

    const asserted = await h.tool("cortex_assert", {
      operation: "add",
      kind: "fact",
      content:
        "Billing follows the ADR integer-cents policy and exception EX-17.",
      claim_key: "billing#currency-wire",
      derived_from: [e1, e2],
      quotes: [
        { evidence_id: e1, quote: policyQuote },
        { evidence_id: e2, quote: exceptionQuote },
      ],
    });
    expect(asserted.isError).toBeUndefined();
    const beliefId = asserted.structuredContent.belief_id as string;

    const before = await h.tool("cortex_recall", {
      query:
        "billing follows ADR integer cents policy exception EX-17 decimal dollars",
      k: 8,
      max_tokens: 4000,
    });
    expect(before.isError).toBeUndefined();
    const beforeBelief = before.structuredContent.items.find(
      (item: { id: string }) => item.id === beliefId,
    );
    expect(beforeBelief).toBeDefined();
    for (const [evidenceId, quote] of [
      [e1, policyQuote],
      [e2, exceptionQuote],
    ] as const) {
      const citation = beforeBelief.citations.find(
        (entry: { evidence_id: string }) => entry.evidence_id === evidenceId,
      );
      expect(citation).toBeDefined();
      expect(citation.quote).toBe(quote);
      expect(citation.quote.length).toBeGreaterThan(0);
      expect(typeof citation.verified_at).toBe("string");
      expect(Number.isNaN(Date.parse(citation.verified_at))).toBe(false);
    }

    const forgotten = await h.tool("cortex_forget", {
      evidence_id: e2,
      reason: "EX-17 revoked",
      crypto_shred: false,
    });
    expect(forgotten.isError).toBeUndefined();

    const after = await h.tool("cortex_recall", {
      query:
        "billing ADR integer cents policy exception EX-17 revoked decimal dollars",
      k: 8,
      max_tokens: 4000,
    });
    expect(after.isError).toBeUndefined();
    const afterBelief = after.structuredContent.items.find(
      (item: { id: string }) => item.id === beliefId,
    );
    expect(afterBelief).toBeDefined();
    const withdrawnCitation = afterBelief.citations.find(
      (entry: { evidence_id: string }) => entry.evidence_id === e2,
    );
    expect(withdrawnCitation).toBeDefined();
    expect(withdrawnCitation.quote).toBeNull();
    expect(withdrawnCitation.quote).not.toBe("");
    expect(withdrawnCitation.verified_at).toBeNull();
    const activeCitation = afterBelief.citations.find(
      (entry: { evidence_id: string }) => entry.evidence_id === e1,
    );
    expect(activeCitation).toBeDefined();
    expect(activeCitation.quote).toBe(policyQuote);
    expect(typeof activeCitation.verified_at).toBe("string");
    expect(Number.isNaN(Date.parse(activeCitation.verified_at))).toBe(false);
    expect(JSON.stringify(afterBelief.citations)).not.toContain(exceptionQuote);
  });

  test("legacy_ambiguous citation also emits quote null and verified_at null", async () => {
    const h = makeHarness();
    const sharedQuote = "shared legacy sentence appears twice";
    const e3 = await recordEvidence(
      h,
      `First head. ${sharedQuote}. First tail.`,
      "cortex://legacy/first",
    );
    const e4 = await recordEvidence(
      h,
      `Second head. ${sharedQuote}. Second tail.`,
      "cortex://legacy/second",
    );

    const belief = await h.engine.assertBelief(
      {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        kind: "fact",
        claimKey: "legacy#ambiguous-wire",
        content:
          "Legacy ambiguous belief projects shared legacy quote without guessing.",
        derivedFrom: [e3, e4],
        quotes: [sharedQuote],
      },
      h.human,
    );

    const recalled = await h.tool("cortex_recall", {
      query: "legacy ambiguous belief shared legacy sentence appears twice",
      k: 10,
      max_tokens: 4000,
    });
    expect(recalled.isError).toBeUndefined();
    const beliefItem = recalled.structuredContent.items.find(
      (item: { id: string }) => item.id === belief.id,
    );
    expect(beliefItem).toBeDefined();
    const citations = beliefItem.citations.filter(
      (entry: { evidence_id: string }) =>
        entry.evidence_id === e3 || entry.evidence_id === e4,
    );
    expect(citations).toHaveLength(2);
    for (const citation of citations) {
      expect(citation.quote).toBeNull();
      expect(citation.quote).not.toBe("");
      expect(citation.verified_at).toBeNull();
    }
    expect(JSON.stringify(beliefItem.citations)).not.toContain(sharedQuote);
  });
});

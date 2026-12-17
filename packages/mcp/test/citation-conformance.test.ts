/**
 * Wave 47 / Group E-19 — MCP citation conformance.
 *
 * Pins the `citations_unresolved` cause taxonomy on the wire: every citation
 * resolution failure maps to `code: "citations_unresolved"` with a structured
 * `details.cause` and `details.violations[]`, and an `evidence_id`-pinned wire
 * quote is verified strictly against that evidence record.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  CortexError,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import { CITATION_CAUSE_CODES, toToolError } from "../src/errors.ts";
import { PRIMARY_PROTOCOL_VERSION, createMcpHttpHandler } from "../src/index.ts";

const PROTOCOL_META = { "io.modelcontextprotocol/protocolVersion": PRIMARY_PROTOCOL_VERSION };

interface Harness {
  engine: CortexEngine;
  human: PrincipalKeypair;
  agent: PrincipalKeypair;
  tool: (name: string, args: Record<string, unknown>) => Promise<any>;
}

function makeHarness(): Harness {
  const engine = new CortexEngine();
  const human = generateKeypair("pr_human", "human");
  const agent = generateKeypair("pr_agent", "agent", "machine-1", "pr_human");
  engine.registerPrincipal(human);
  engine.registerPrincipal(agent);
  const handler = createMcpHttpHandler(engine, agent, { defaultScopeId: DEFAULT_PRIVATE_SCOPE_ID });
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
  return { engine, human, agent, tool };
}

async function record(h: Harness, content: string): Promise<string> {
  const result = await h.tool("cortex_record", {
    content,
    source_class: "human_message",
    crypto_shred: false,
  });
  expect(result.isError).toBeUndefined();
  return result.structuredContent.evidence_id as string;
}

async function assertWithQuote(
  h: Harness,
  args: {
    claimKey: string;
    derivedFrom: string[];
    evidenceId: string;
    quote: string;
  },
): Promise<any> {
  return h.tool("cortex_assert", {
    operation: "add",
    kind: "fact",
    content: `Claim: ${args.claimKey}`,
    claim_key: args.claimKey,
    derived_from: args.derivedFrom,
    quotes: [{ evidence_id: args.evidenceId, quote: args.quote }],
  });
}

describe("citations_unresolved cause taxonomy (errors.ts)", () => {
  test("maps every citation cause to citations_unresolved with details.cause", () => {
    for (const cause of CITATION_CAUSE_CODES) {
      const mapped = toToolError(
        new CortexError(cause, `failed with ${cause}`, { evidence_id: "ev_abc", quote: "q" }),
      );
      expect(mapped.code).toBe("citations_unresolved");
      expect(mapped.details["cause"]).toBe(cause);
      expect(mapped.details["cortex_code"]).toBe(cause);
    }
  });
});

describe("cortex_assert evidence_id-scoped citation verification", () => {
  test("accepts a quote verified against its pinned evidence", async () => {
    const h = makeHarness();
    const pricing = await record(h, "Approved by A. Weber on 2026-09-12.");
    const ok = await assertWithQuote(h, {
      claimKey: "price#approved",
      derivedFrom: [pricing],
      evidenceId: pricing,
      quote: "Approved by A. Weber on 2026-09-12.",
    });
    expect(ok.isError).toBeUndefined();
    expect(ok.structuredContent.standing).toBe("accepted");
  });

  test("rejects misattributed, paraphrased, missing, cross-scope and retracted citations with precise causes", async () => {
    const h = makeHarness();
    const pricing = await record(h, "Approved by A. Weber on 2026-09-12.");
    const release = await record(h, "The release is scheduled for Friday afternoon.");
    const otherScope = h.engine.createScope({ name: "Other MCP Scope", kind: "private" }, h.human);
    const foreign = await h.engine.recordEvidence(
      { scopeId: otherScope.id, content: "Cross-scope evidence sentence.", sourceClass: "doc" },
      h.human,
    );
    const retracted = await record(h, "Retracted source sentence.");
    h.engine.forget({ evidenceId: retracted, reason: "no longer valid", cryptoShred: false }, h.human);

    // parent_mismatch: active same-scope evidence that is not in derived_from
    const mismatch = await assertWithQuote(h, {
      claimKey: "cause#mismatch",
      derivedFrom: [pricing],
      evidenceId: release,
      quote: "The release is scheduled for Friday afternoon.",
    });
    expect(mismatch.isError).toBe(true);
    expect(mismatch.structuredContent.code).toBe("citations_unresolved");
    expect(mismatch.structuredContent.details.cause).toBe("parent_mismatch");
    expect(mismatch.structuredContent.details.violations).toEqual([
      { evidence_id: release, quote: "The release is scheduled for Friday afternoon." },
    ]);

    // parent_cross_scope
    const crossScope = await assertWithQuote(h, {
      claimKey: "cause#cross_scope",
      derivedFrom: [pricing],
      evidenceId: foreign.id,
      quote: "Cross-scope evidence sentence.",
    });
    expect(crossScope.isError).toBe(true);
    expect(crossScope.structuredContent.code).toBe("citations_unresolved");
    expect(crossScope.structuredContent.details.cause).toBe("parent_cross_scope");

    // parent_retracted
    const retractedResult = await assertWithQuote(h, {
      claimKey: "cause#retracted",
      derivedFrom: [pricing],
      evidenceId: retracted,
      quote: "Retracted source sentence.",
    });
    expect(retractedResult.isError).toBe(true);
    expect(retractedResult.structuredContent.code).toBe("citations_unresolved");
    expect(retractedResult.structuredContent.details.cause).toBe("parent_retracted");

    // parent_missing
    const missing = await assertWithQuote(h, {
      claimKey: "cause#missing",
      derivedFrom: [pricing],
      evidenceId: "ev_missing_parent_123456",
      quote: "Approved by A. Weber on 2026-09-12.",
    });
    expect(missing.isError).toBe(true);
    expect(missing.structuredContent.code).toBe("citations_unresolved");
    expect(missing.structuredContent.details.cause).toBe("parent_missing");

    // quote_not_verbatim (case mismatch on a pinned parent)
    const paraphrase = await assertWithQuote(h, {
      claimKey: "cause#non_verbatim",
      derivedFrom: [pricing],
      evidenceId: pricing,
      quote: "approved by a. weber on 2026-09-12.",
    });
    expect(paraphrase.isError).toBe(true);
    expect(paraphrase.structuredContent.code).toBe("citations_unresolved");
    expect(paraphrase.structuredContent.details.cause).toBe("quote_not_verbatim");

    // quote_not_found (invented quote)
    const absent = await assertWithQuote(h, {
      claimKey: "cause#not_found",
      derivedFrom: [pricing],
      evidenceId: pricing,
      quote: "Nobody said this.",
    });
    expect(absent.isError).toBe(true);
    expect(absent.structuredContent.code).toBe("citations_unresolved");
    expect(absent.structuredContent.details.cause).toBe("quote_not_found");

    // Misattribution inside derived_from: text exists in `release`, pinned to `pricing`.
    const misattributedParent = await assertWithQuote(h, {
      claimKey: "cause#misattributed_parent",
      derivedFrom: [pricing, release],
      evidenceId: pricing,
      quote: "The release is scheduled for Friday afternoon.",
    });
    expect(misattributedParent.isError).toBe(true);
    expect(misattributedParent.structuredContent.code).toBe("citations_unresolved");
    expect(misattributedParent.structuredContent.details.cause).toBe("quote_not_found");
    expect(misattributedParent.structuredContent.details.evidence_id).toBe(pricing);
  });
});
